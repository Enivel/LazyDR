"use client";

import { useEffect, useState } from "react";
import { Switch } from "@base-ui/react/switch";
import { ArrowUpRight, Check, Copy, Database, KeyRound, LockKeyhole, RefreshCw, Repeat2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { saasFetch, send, shortDate, type Health } from "./api";
import { ErrorNotice } from "./common";
import type { RunnerController } from "./global-bar";

type Connection = NonNullable<Health["cloud"]>;

function connectionState(data?: Connection) {
  if (!data) return "读取设置中";
  if (!data.enabled) return "仅用本地库";
  if (data.revoked) return "权限已撤销";
  if (data.deviceError) return "设备待确认";
  if (data.credentialError) return "凭据异常";
  if (data.pulling) return data.configured ? "同步中" : "正在连接";
  if (data.lastError) return "同步异常";
  if (!data.configured) return "正在连接";
  if (data.readOnly) return "仅可读取";
  return data.lastPullAt ? "已连接" : "等待同步";
}

function syncSummary(data: Connection) {
  if (!data.enabled) return "关闭不会撤回已分享的内容，也不会删除本地数据。";
  if (data.revoked) return "本机公共库权限已被撤销，请联系管理员。本地任务仍可运行。";
  if (data.deviceError) return data.deviceError + "本地任务仍可运行。";
  if (data.credentialError) {
    return data.credentialSource === "environment" ? "预设连接信息不完整，请联系管理员。本地任务仍可运行。"
      : "无法读取本机保存的凭据，请检查原工作台的数据和密钥文件。";
  }
  if (data.lastError) return "同步暂未成功，已继续使用本地库。工作台会自动重试。";
  if (!data.lastPullAt) return "正在自动获取公共站点和回放，本地任务可以照常运行。";
  return "最近同步 " + shortDate(data.lastPullAt) + (data.readOnly ? "" : " · 已提交 " + data.pushCount + " 次更新");
}

export function CommunityLibrary({ ctrl }: { ctrl: RunnerController }) {
  const data = ctrl.health?.cloud;
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState(false);
  const [error, setError] = useState("");
  const enabled = Boolean(data?.enabled);
  const env = data?.credentialSource === "environment";
  const saved = data?.credentialSource === "local";
  const automatic = data?.credentialSource === "automatic";
  const connected = data?.configured && !data.readOnly && !data.lastError && data.lastPullAt;

  async function update(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await action();
      await ctrl.refreshHealth();
      setEdit(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "更新失败，请稍后重试");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section id="community-library" className="ws-surface space-y-3 rounded-2xl p-5" aria-labelledby="library-heading">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[#dff4ff] text-[#0284c7]">
            <Database className="size-4" />
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="library-heading" className="text-sm font-semibold">公共外链库</h2>
              <Badge variant="secondary" aria-live="polite" className={connected ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-600"}>
                {connectionState(data)}
              </Badge>
            </div>
            <p id="library-description" className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {data?.readOnly ? "管理员预设的连接只有读取权限。可下载公共站点和回放。"
                : enabled ? <>{automatic && !data?.revoked && !data?.credentialError && "启动时自动连接，无需登录或配置。"}连接后可复用社区验证过的提交流程，也会自动分享新站点和成功步骤。</>
                : data ? "已停止下载和贡献。保留已同步的站点与回放，本机仍可挖链、探索、发布和核验。" : "正在读取本机的连接偏好…"}
            </p>
          </div>
        </div>
        <Switch.Root
          checked={enabled} disabled={!data || busy}
          onCheckedChange={(checked) => void update(() => send("cloud/config", { enabled: checked }, "PATCH"))}
          aria-label="连接公共外链库" aria-describedby="library-description"
          className="mt-1 inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full bg-slate-300 p-0.5 outline-offset-4 transition-colors data-checked:bg-sky-600 data-disabled:cursor-wait data-disabled:opacity-60"
        >
          <Switch.Thumb className="size-5 rounded-full bg-white shadow-sm transition-transform data-checked:translate-x-5 motion-reduce:transition-none" />
        </Switch.Root>
      </div>

      <div className="grid gap-3 rounded-xl border border-[#dce8f5] bg-[#f7fbff] px-3.5 py-3 text-xs leading-relaxed sm:grid-cols-2 sm:gap-6">
        <div className="flex items-start gap-2">
          <Repeat2 className="mt-0.5 size-4 shrink-0 text-sky-700" />
          <div>
            <p className="font-medium">{data?.readOnly ? "可从公共库获取" : data && !enabled ? "开启后参与共建" : "参与共建"}</p>
            <p className="mt-0.5 text-muted-foreground">公开站点、标签、指标、操作笔记和回放步骤。样例保留篇幅和链接格式，用占位符代替真实内容。</p>
          </div>
        </div>
        <div className="flex items-start gap-2">
          <LockKeyhole className="mt-0.5 size-4 shrink-0 text-emerald-700" />
          <div>
            <p className="font-medium">不向公共库共享</p>
            <p className="mt-0.5 text-muted-foreground">项目名和网址、联系人、账号密码、正文、任务记录和截图。请勿在笔记和标签里填写私人信息。</p>
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="min-w-0 flex-1 basis-56 text-muted-foreground">
          {data && syncSummary(data)}
          {data?.deviceChanged && !data.deviceError && <span className="ml-1">已为此数据库绑定独立设备身份。</span>}
          {enabled && env && !data?.credentialError && <span className="ml-1">使用预设连接。</span>}
        </div>
        {data?.enabled && !data.revoked && !data.credentialError && (
          <Button variant="outline" size="sm" disabled={busy || data.pulling}
            onClick={() => void update(() => send("cloud/sync", {}))}>
            <RefreshCw data-icon="inline-start" className={data.pulling ? "animate-spin" : ""} />{data.lastError ? "重试连接" : "同步一次"}
          </Button>
        )}
        {saved && (
          <Button variant="outline" size="sm" disabled={busy}
            onClick={() => { setError(""); setEdit(true); }}>
            <KeyRound data-icon="inline-start" />管理个人令牌
          </Button>
        )}
      </div>
      <details className="text-xs leading-relaxed text-muted-foreground">
        <summary className="w-fit cursor-pointer font-medium text-sky-800">查看完整共享范围</summary>
        <p className="mt-1.5">此设置对本机所有项目生效。回放时填入当前项目的资料。公共库还会同步站点入口、提交条件、表单结构和回放成败。</p>
        <p className="mt-1">{automatic ? "系统用随机设备标识记录贡献，不会创建云端账号。本地管理员只有本机管理权限，接入公共库时是普通贡献者。本机的人工指导和黑名单不会上传。" : "公共库会记录连接身份和设备标识，用于贡献统计和纠错。"}</p>
        <p className="mt-1">协同挖链会共享公开同行域名、来源域名和站点评分。项目监控使用代号。关闭公共库后，协同挖链也会停止。</p>
        <p className="mt-1">本地挖链默认会读取 dev.to 和 Show HN 的公开榜单，可在「外链库管理 → 自动挖链」单独关闭。模型、DataForSEO 和发布目标网站仍按各自配置处理任务数据。</p>
      </details>
      {!edit && <ErrorNotice message={error} />}
      {edit && (
        <Dialog open onOpenChange={(open) => { if (!open && !busy) { setEdit(false); setError(""); } }}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>管理个人令牌</DialogTitle>
              <DialogDescription>本机正在使用已有的个人令牌。可直接改用自动连接，已有贡献仍归原账号。</DialogDescription>
            </DialogHeader>
            {enabled && (
              <form id="community-token" className="space-y-3 text-sm" onSubmit={(event) => {
                event.preventDefault();
                const token = String(new FormData(event.currentTarget).get("token") ?? "").trim();
                void update(() => send("cloud/token", { token }, "PUT"));
              }}>
                <p className="text-xs leading-relaxed text-muted-foreground">若要继续按个人账号记录贡献，可在
                  <a className="inline-flex items-center font-medium text-sky-700 underline underline-offset-2" href="https://app.lazydr.com/?tab=settings" target="_blank" rel="noreferrer">云端系统设置<ArrowUpRight className="size-3" /></a>
                  的高级设置中管理原令牌。
                </p>
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium">更换个人令牌</span>
                  <Input type="password" name="token" required maxLength={128} autoComplete="off" spellCheck={false} placeholder="hubc_…" />
                </label>
              </form>
            )}
            <ErrorNotice message={error} />
            <DialogFooter>
              {saved && <Button variant="outline" disabled={busy} onClick={() => {
                if (window.confirm("移除本机保存的个人令牌？" + (enabled ? "将自动连接公共库。" : "下次开启公共库时将自动连接。") + "云端令牌和本地数据会保留。")) void update(() => send("cloud/token", undefined, "DELETE"));
              }}>改用自动连接</Button>}
              <Button variant="outline" disabled={busy} onClick={() => { setEdit(false); setError(""); }}>取消</Button>
              {enabled && <Button type="submit" form="community-token" disabled={busy}>{busy ? "验证中…" : "验证并连接"}</Button>}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}

type TokenInfo = { id: string; prefix: string; revokedAt: string | null; role: "ro" | "contributor" };
const tokenPath = "/api/auth/community-tokens";

/** 只在云端设置打开对话框后读取令牌状态。创建始终由用户操作，已有令牌会明确提示轮换。 */
export function CommunityTokenManager() {
  const [open, setOpen] = useState(false);
  return (
    <section className="flex flex-wrap items-center justify-between gap-3 py-3">
      <div>
        <h2 className="font-medium">个人协作令牌</h2>
        <p className="mt-1 leading-relaxed text-muted-foreground">自部署版已支持自动连接。此处可管理旧版或已绑定个人账号的连接。</p>
      </div>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}><KeyRound data-icon="inline-start" />管理协作令牌</Button>
      {open && <TokenDialog onClose={() => setOpen(false)} />}
    </section>
  );
}

function TokenDialog({ onClose }: { onClose: () => void }) {
  const [active, setActive] = useState<TokenInfo | null>();
  const [token, setToken] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void saasFetch(tokenPath, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error();
        const { tokens } = await res.json() as { tokens: TokenInfo[] };
        setActive(tokens.find((t) => !t.revokedAt) ?? null);
      })
      .catch(() => { if (!controller.signal.aborted) setError("无法读取协作令牌状态，请重新登录后重试。"); });
    return () => controller.abort();
  }, []);

  async function change(revoke: boolean) {
    if (active && !window.confirm(revoke
      ? "撤销后，使用此令牌的本地工作台将无法同步。确定撤销？"
      : "每个账号只能保留一个有效协作令牌。重新生成会使原令牌失效，继续生成？")) return;
    setBusy(true);
    setError("");
    try {
      const res = revoke && active
        ? await saasFetch(tokenPath + "/" + encodeURIComponent(active.id), { method: "DELETE" })
        : await saasFetch(tokenPath, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ role: "contributor", label: "自部署工作台" }),
          });
      if (!res.ok) throw new Error();
      const result = await res.json();
      if (revoke ? !result.revoked : !result.rawToken || !result.id) throw new Error();
      setActive(revoke ? null : { id: result.id, prefix: result.prefix, role: result.role, revokedAt: null });
      setToken(revoke ? "" : result.rawToken);
      setCopied(false);
    } catch {
      setError("操作失败，请重新打开窗口确认令牌状态。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(value) => { if (!value && !busy) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>个人协作令牌</DialogTitle>
          <DialogDescription>令牌仅供已绑定账号的工作台或旧版客户端使用。新版工作台启动时会自动连接公共外链库。</DialogDescription>
        </DialogHeader>
        <ErrorNotice message={error} />
        {token ? (
          <div className="space-y-2 text-xs">
            <p>完整令牌仅显示一次，请在关闭前复制并妥善保存。</p>
            <div className="flex gap-2">
              <Input aria-label="新协作令牌" type="password" readOnly value={token} onFocus={(e) => e.target.select()} />
              <Button variant="outline" onClick={async () => {
                try { await navigator.clipboard.writeText(token); setCopied(true); setError(""); }
                catch { setError("无法访问剪贴板，请选中令牌手动复制。"); }
              }}>{copied ? <Check /> : <Copy />}{copied ? "已复制" : "复制令牌"}</Button>
            </div>
          </div>
        ) : (
          <p className="text-sm">{active === undefined ? error ? "令牌状态未知" : "正在读取令牌状态…" : active
            ? "当前令牌 " + active.prefix + (active.role === "ro" ? "（只读）" : "（读写）")
            : "当前账号还没有协作令牌。"}</p>
        )}
        <DialogFooter>
          {active && <Button variant="destructive" disabled={busy} onClick={() => void change(true)}>撤销令牌</Button>}
          <Button variant="outline" disabled={busy} onClick={onClose}>关闭</Button>
          {!token && <Button disabled={busy || active === undefined} onClick={() => void change(false)}>{active ? "重新生成" : "生成协作令牌"}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
