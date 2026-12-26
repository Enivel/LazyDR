"use client";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { CheckCircle2, Laptop, PlugZap, ShieldAlert, ShieldCheck, XCircle } from "lucide-react";
import { GlacierAuthBackdrop, GoogleColorIcon, LazyDrLogo } from "@/components/lazydr-brand";
import { saasFetch, saasUrl } from "@/components/linkbuilder/api";
import { Button, buttonVariants } from "@/components/ui/button";

type DeviceInspect = {
  id: string;
  userCode: string;
  status: string;
  hostname: string | null;
  platform: string | null;
  expiresAt: string;
};

type AuthMe = {
  authenticated: boolean;
  tenant: { id: string; email: string; name: string } | null;
};

function DeviceConnectContent() {
  const params = useSearchParams();
  const code = (params.get("code") || "").trim().toUpperCase();
  const [attempt, setAttempt] = useState(0);
  return <DeviceRequest key={`${code}:${attempt}`} code={code} retry={() => setAttempt((n) => n + 1)} />;
}

function DeviceRequest({ code, retry }: { code: string; retry: () => void }) {
  const [me, setMe] = useState<AuthMe | null>(null);
  const [device, setDevice] = useState<DeviceInspect | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [approvedInfo, setApprovedInfo] = useState<{ bridgeTokenPrefix: string; mcpTokenPrefix: string } | null>(null);
  const [denied, setDenied] = useState(false);

  const [now, setNow] = useState(() => Date.now());
  const [connection, setConnection] = useState<"waiting" | "online" | "unknown">("waiting");
  const [checkSeq, setCheckSeq] = useState(0);
  const expiry = device ? Date.parse(device.expiresAt) : 0;
  const remaining = Math.max(0, Math.ceil((expiry - now) / 1000));
  const expired = device?.status === "expired" || (device?.status === "pending" && !remaining);

  useEffect(() => {
    if (!code) return;
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([
      saasFetch("/api/auth/me", { signal }),
      saasFetch(`/api/auth/device/inspect?code=${encodeURIComponent(code)}`, { signal }),
    ]).then(async ([meRes, devRes]) => {
      if (!meRes.ok && meRes.status !== 401) throw new Error("无法核对当前账号，请稍后重试。");
      const account = meRes.ok ? await meRes.json() as AuthMe : { authenticated: false, tenant: null };
      const info = await devRes.json() as DeviceInspect & { error?: string };
      if (!devRes.ok || info.userCode !== code || !Number.isFinite(Date.parse(info.expiresAt))) {
        throw new Error(info.error || "未找到匹配的设备授权码，请让 AI 助手重新发起接入。");
      }
      if (signal.aborted) return;
      setMe(account);
      setDevice(info);
      setNow(Date.now());
    }).catch((e) => {
      if (!signal.aborted) setError(e instanceof Error ? e.message : "无法读取授权信息，请重试。");
    }).finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [code]);

  useEffect(() => {
    if (device?.status !== "pending" || expired || denied || connection === "online") return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [device, expired, denied, connection]);

  const online = connection === "online";
  // 只认本次签发的凭据，避免其他已连接电脑造成成功误报。
  useEffect(() => {
    if (!approvedInfo?.bridgeTokenPrefix || online) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const check = async () => {
      try {
        const res = await saasFetch("/api/bridge/clients", { signal: controller.signal });
        if (!res.ok) throw new Error();
        const data = await res.json() as { clients: Array<{ prefix?: string; online: boolean }> };
        if (controller.signal.aborted) return;
        if (data.clients.some((client) => client.prefix === approvedInfo.bridgeTokenPrefix && client.online)) {
          setConnection("online");
          return;
        }
        setConnection("waiting");
      } catch {
        if (controller.signal.aborted) return;
        setConnection("unknown");
      }
      if (!expired) timer = window.setTimeout(check, 5000);
    };
    void check();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [approvedInfo, checkSeq, expired, online]);

  const handleApprove = async () => {
    if (!device || device.status !== "pending" || Date.now() >= expiry) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await saasFetch("/api/auth/device/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userCode: code }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string; approved?: boolean; bridgeTokenPrefix?: string; mcpTokenPrefix?: string };
      if (!res.ok || !json.approved || !json.bridgeTokenPrefix) throw new Error(json.error || "授权结果未确认，请刷新核对。");
      setApprovedInfo({
        bridgeTokenPrefix: json.bridgeTokenPrefix || "",
        mcpTokenPrefix: json.mcpTokenPrefix || "",
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "授权失败");
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeny = async () => {
    setSubmitting(true);
    try {
      const res = await saasFetch("/api/auth/device/deny", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userCode: code }),
      });
      if (!res.ok || !(await res.json()).denied) throw new Error("未能确认已拒绝，请重试。");
      setDenied(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "拒绝请求失败，请重试。");
    } finally {
      setSubmitting(false);
    }
  };

  const countdown = `${Math.floor(remaining / 60)} 分 ${String(remaining % 60).padStart(2, "0")} 秒`;
  const returnTo = `/auth/connect${code ? `?code=${encodeURIComponent(code)}` : ""}`;

  return (
    <main className="relative flex min-h-screen flex-col items-center justify-center overflow-hidden bg-white px-4 py-12">
      <GlacierAuthBackdrop />
      <div className="relative z-10 w-full min-w-0 max-w-lg">
        <div className="mb-5 flex items-center justify-between px-1">
          <a
            href="https://lazydr.com"
            className="inline-flex items-center gap-2 text-sm font-bold tracking-tight text-[#0b0f17] transition hover:opacity-80"
          >
            <LazyDrLogo className="size-7" />
            <span>LazyDR</span>
          </a>
          {me?.authenticated && me.tenant && (
            <span className="min-w-0 break-all rounded-full border border-[#dbe6f0] bg-white/90 px-3 py-1 text-xs font-medium text-[#475569] backdrop-blur">
              {me.tenant.email}
            </span>
          )}
        </div>
        <div className="rounded-2xl border border-[#dbe6f0] bg-white/95 p-7 shadow-[0_2px_6px_rgba(11,37,69,0.04),0_24px_56px_-22px_rgba(11,37,69,0.18)] backdrop-blur-md">
          <div className="mb-5 flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[#c9eeff] bg-[#f2faff] px-3 py-1 text-xs font-semibold text-[#0b2545]">
              <PlugZap className="size-3.5 text-[#0284c7]" />
              设备与 MCP 授权确认
            </span>
          </div>

        {!code ? (
          <div className="space-y-3 text-sm text-muted-foreground">
            <h1 className="text-lg font-semibold text-foreground">缺少设备授权码</h1>
            <p>在工作台顶部点击「设备」，复制接入指令给执行电脑上的 AI 助手。请使用助手提供的完整授权链接。</p>
            <Link href="/publish" className={buttonVariants({ variant: "outline", size: "sm" })}>返回外链工作台</Link>
          </div>
        ) : loading ? (
          <p className="py-6 text-sm text-muted-foreground">正在校验设备授权请求…</p>
        ) : approvedInfo ? (
          <div className="space-y-4">
            <div role="status" className="flex items-start gap-3 rounded-xl border bg-muted/20 p-4">
              {connection === "online" ? <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-emerald-600" /> : <Laptop className="mt-0.5 size-5 shrink-0" />}
              <div className="space-y-1">
                <h1 className="text-base font-semibold text-foreground">
                  {connection === "online" ? "已授权，执行电脑已连接" : connection === "unknown" ? "已授权，暂时无法确认连接" : "已授权，等待电脑连接"}
                </h1>
                <p className="text-sm text-muted-foreground">
                  {connection === "online" ? "工作台已检测到这台电脑在线。发布需要 Google 时，请在这台电脑的 Ego 中登录。"
                    : expired ? "授权码领取时间已过。若助手尚未领取授权，请让它重新发起接入。已领取的设备可重新检查连接。"
                    : "请保持本地 AI 助手运行，等待它领取授权并启动 Ego 连接。若助手已退出，请重新发起接入。"}
                </p>
              </div>
            </div>
            {connection !== "online" && !expired && <p className="text-sm text-muted-foreground">授权码可领取时间还剩 {countdown}</p>}
            <details className="break-all rounded-lg border p-3 text-xs text-muted-foreground">
              <summary className="cursor-pointer">查看已签发密钥的标识</summary>
              <p className="mt-2">Ego {approvedInfo.bridgeTokenPrefix} · MCP {approvedInfo.mcpTokenPrefix}</p>
            </details>
            <div className="flex flex-wrap justify-end gap-2">
              {connection !== "online" && <Button size="sm" variant="outline" onClick={() => setCheckSeq((n) => n + 1)}>重新检查连接</Button>}
              <Link href="/publish" className={buttonVariants({ size: "sm" })}>进入外链工作台</Link>
            </div>
          </div>
        ) : denied ? (
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-destructive">
              <XCircle className="size-5" />
              <h1 className="text-base font-semibold">已拒绝本次设备接入请求</h1>
            </div>
            <p className="text-sm text-muted-foreground">未签发任何令牌，你可以安全关闭此标签页。</p>
          </div>
        ) : !device || expired || device.status !== "pending" ? (
          <div className="space-y-3 text-sm">
            <h1 className="font-semibold">{!device ? "无法确认设备" : expired ? "设备授权码已过期" : device.status === "denied" ? "该请求已拒绝" : "该授权请求已处理"}</h1>
            <p className="text-muted-foreground">{error || (device?.status === "consumed" || device?.status === "approved" ? "请返回工作台，在「设备」中确认目标电脑是否在线。" : "请在执行电脑上让 AI 助手重新发起接入，并使用新授权链接。")}</p>
            <div className="flex flex-wrap gap-2">
              {!device && <Button size="sm" onClick={retry}>重新检查</Button>}
              <Link href="/publish" className={buttonVariants({ variant: "outline", size: "sm" })}>返回工作台</Link>
            </div>
          </div>
        ) : !me?.authenticated ? (
          <div className="space-y-5">
            <div className="space-y-1.5">
              <h1 className="text-lg font-semibold text-foreground">先用 Google 账号登录以核验身份</h1>
              <p className="text-sm text-muted-foreground">
                请登录要管理这些任务的工作台账号。发布用的 Google 会话需在执行电脑的 Ego 浏览器中单独确认。
              </p>
            </div>
            <div className="rounded-xl border border-[#c9eeff] bg-[#f2faff] px-4 py-4 text-center">
              <div className="text-xs font-medium text-[#475569]">待确认设备码 · 剩余 {countdown}</div>
              <div className="mt-1 break-all font-mono text-2xl font-semibold tracking-[0.18em] text-[#0b2545]">{code}</div>
            </div>
            <a href={saasUrl(`/api/auth/google/start?returnTo=${encodeURIComponent(returnTo)}`)} className={buttonVariants({ size: "lg", className: "h-11 w-full gap-2.5 rounded-full bg-[#181818] text-sm font-semibold hover:bg-[#272727]" })}>
                <span className="flex size-5 items-center justify-center rounded-full bg-white">
                  <GoogleColorIcon className="size-3.5" />
                </span>
                使用 Google 账号登录并继续
            </a>
          </div>
        ) : (
          <div className="space-y-5">
            <div className="space-y-1.5">
              <h1 className="text-lg font-semibold text-foreground">确认允许你的本地设备接入？</h1>
              <p className="text-sm text-muted-foreground">
                请核对工作台账号、设备名与助手提供的设备码。重新授权会替换同名设备的旧连接密钥。
              </p>
            </div>

            {error && (
              <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                <ShieldAlert className="mt-0.5 size-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <div className="rounded-xl border border-[#c9eeff] bg-[#f2faff] p-4">
              <div className="text-center">
                <div className="text-xs font-medium text-[#475569]">设备确认码 · 剩余 {countdown}</div>
                <div className="mt-1 break-all font-mono text-2xl font-semibold tracking-[0.18em] text-[#0b2545]">{code}</div>
              </div>
              {device && (
                <div className="mt-3 flex flex-wrap items-center justify-center gap-3 break-all border-t border-[#c9eeff]/80 pt-3 text-xs text-[#475569]">
                  <span className="inline-flex items-center gap-1">
                    <Laptop className="size-3.5 text-[#0284c7]" />
                    {device.hostname || "未命名设备"}
                  </span>
                  {device.platform && <span>系统：{device.platform}</span>}
                </div>
              )}
            </div>

            <ul className="space-y-2 rounded-xl border border-[#e2e8f0] bg-white p-3.5 text-xs text-[#475569]">
              <li className="flex items-start gap-2">
                <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-600" />
                <span><strong className="text-foreground">本地 Ego 浏览器执行桥</strong>：仅在当前后台运行（不写开机自启），随时可在网页一键断开。</span>
              </li>
              <li className="flex items-start gap-2">
                <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-600" />
                <span><strong className="text-foreground">云端远程 MCP 工具（lazydr）</strong>：授权 AI 助手操作你的隔离项目与任务队列，可独立吊销。</span>
              </li>
            </ul>

              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button variant="outline" className="rounded-full px-4" disabled={submitting} onClick={() => void handleDeny()}>
                  拒绝
                </Button>
                <Button className="rounded-full px-5" disabled={submitting || !device} onClick={() => void handleApprove()}>
                  {submitting ? "授权中…" : "允许连接并配置 MCP"}
                </Button>
              </div>
          </div>
        )}
        </div>
      </div>
    </main>
  );
}

export default function DeviceConnectPage() {
  return (
    <Suspense fallback={<div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">正在加载授权页…</div>}>
      <DeviceConnectContent />
    </Suspense>
  );
}
