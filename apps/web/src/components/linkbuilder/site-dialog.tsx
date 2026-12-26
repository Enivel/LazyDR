"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Compass, Copy, Eye, EyeOff, History, LoaderCircle, RotateCcw, Save, Send } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, scoreLabel, formatCompactCount, jobDisplayTime, metricsFlagLabel, send, shortDate, type Job, type Meta, type Page, type Playbook, type Site } from "./api";
import { ErrorNotice, ExternalLink, SiteStatusMenu, StatusBadge, useResource } from "./common";
import { attributeChips } from "./sites";
import { SiteTagEditor } from "./tags";

type RecipeInfo = { status: "active" | "disabled" | "stale"; steps: unknown[]; successCount: number; failureCount: number; lastUsedAt: string | null; createdAt: string };
type Detail = {
  site: Site;
  recipe: RecipeInfo | null;
  playbook: Playbook | null;
  versions: Playbook[];
  account: { email?: string; method?: string; status?: string; hasPassword: boolean; note?: string | null };
  redacted?: boolean;
  hasRecipe?: boolean;
};
const authorLabel = { ai: "AI", human: "人工", migration: "迁移" } as const;

type SiteDialogProps = {
  host: string;
  meta: Meta | null;
  isAdmin?: boolean;
  onClose: () => void;
  onCreateBatch: (kind: "explore" | "publish", hosts: string[]) => void;
  onOpenJob: (id: string) => void;
  onChanged: () => void;
};

export function SiteDialog(props: SiteDialogProps) {
  return <SiteDialogContent key={props.host} {...props} />;
}

function SiteDialogContent({
  host,
  meta,
  isAdmin = true,
  onClose,
  onCreateBatch,
  onOpenJob,
  onChanged,
}: SiteDialogProps) {
  const detail = useResource<Detail>(`sites/${encodeURIComponent(host)}`, 0);
  const jobs = useResource<Page<Job>>(`jobs?sourceHost=${encodeURIComponent(host)}&pageSize=20`, 8000);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState("overview");
  const [revealedPassword, setRevealedPassword] = useState<string | null>(null);
  const [passwordLoading, setPasswordLoading] = useState(false);
  const [passwordCopied, setPasswordCopied] = useState(false);

  const passwordRequest = useRef<AbortController | null>(null);
  const copiedTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    passwordRequest.current?.abort();
    window.clearTimeout(copiedTimer.current);
  }, []);

  const loadAccountPassword = async () => {
    if (revealedPassword !== null) return revealedPassword;
    const controller = new AbortController();
    passwordRequest.current = controller;
    setPasswordLoading(true);
    setError(null);
    try {
      const res = await api<{ hasPassword: boolean; password: string | null }>(
        `sites/${encodeURIComponent(host)}/account-password`,
        { signal: controller.signal },
      );
      return controller.signal.aborted ? null : (res.password ?? "");
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "读取密码失败");
      return null;
    } finally {
      if (!controller.signal.aborted) setPasswordLoading(false);
    }
  };

  const toggleRevealPassword = async () => {
    if (revealedPassword !== null) {
      setRevealedPassword(null);
      return;
    }
    const pwd = await loadAccountPassword();
    if (pwd !== null) setRevealedPassword(pwd);
  };

  const copyAccountPassword = async () => {
    const pwd = await loadAccountPassword();
    if (!pwd) return;
    try {
      await navigator.clipboard.writeText(pwd);
      if (passwordRequest.current?.signal.aborted) return;
      setPasswordCopied(true);
      window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setPasswordCopied(false), 2000);
    } catch {
      setRevealedPassword(pwd);
      setError("浏览器未授予剪贴板权限，已为你展开密码，请手动复制。");
    }
  };

  const data = detail.data;
  const run = async (task: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await task();
      await detail.refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(false);
    }
  };

  const site = data?.site;
  const canManage = isAdmin && !data?.redacted;
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[94vh] overflow-y-auto sm:max-w-5xl">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            {host}
            {site &&
              (canManage ? (
                <SiteStatusMenu
                  status={site.status}
                  disabled={busy}
                  onSelect={(next) => {
                    const blocked = next === "blocked" || next === "unsupported";
                    void run(() =>
                      send(
                        `sites/${encodeURIComponent(host)}`,
                        {
                          status: next,
                          blockCode: blocked ? (site.blockCode ?? "other") : null,
                          blockReason: blocked ? (site.blockReason ?? null) : null,
                        },
                        "PATCH",
                      ),
                    );
                  }}
                />
              ) : (
                <StatusBadge kind="site" status={site.status} />
              ))}
            {site?.linkType && <Badge variant="outline">{site.linkType}</Badge>}
          </DialogTitle>
          <DialogDescription>
            {site ? <ExternalLink url={site.entryUrl}>{site.title || site.entryUrl}</ExternalLink> : "加载中…"}
          </DialogDescription>
        </DialogHeader>
        <ErrorNotice message={error ?? detail.error} />
        {site && (
          <Tabs value={canManage ? tab : "overview"} onValueChange={(v) => setTab(String(v))}>
            <TabsList>
              <TabsTrigger value="overview">
                概览与任务
                {jobs.data?.total ? <span className="ml-1 text-xs text-muted-foreground">({jobs.data.total})</span> : null}
              </TabsTrigger>
              {canManage && (
                <TabsTrigger value="settings">
                  笔记与设置
                  {data?.playbook ? <span className="ml-1 text-xs text-muted-foreground">v{data.playbook.version}</span> : null}
                </TabsTrigger>
              )}
            </TabsList>

            <TabsContent value="overview" className="mt-3 flex flex-col gap-4">
              <div className="grid gap-4 text-sm md:grid-cols-3">
                <div className="rounded-lg border p-3 md:col-span-2">
                  <p className="mb-2 text-xs font-medium text-muted-foreground">站点属性</p>
                  <div className="flex flex-wrap gap-1">
                    {attributeChips(site).map((chip) => (
                      <Badge key={chip} variant="outline">
                        {chip}
                      </Badge>
                    ))}
                    {!attributeChips(site).length && <span className="text-muted-foreground">尚未探索</span>}
                  </div>
                  {(site.attributes.metricsUpdatedAt || site.attributes.spamScore != null) && (
                    <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md bg-muted/40 px-2.5 py-1.5 text-xs tabular-nums">
                      <span>
                        {scoreLabel(site.attributes)} <strong>{site.attributes.authorityScore ?? "—"}</strong>
                      </span>
                      <span>
                        {(site.attributes.metricsDatabase ?? "us").toUpperCase()} 月自然流量 <strong>{formatCompactCount(site.attributes.organicTraffic)}</strong>
                      </span>
                      {site.attributes.organicKeywords != null && (
                        <span>
                          自然词数：<strong>{formatCompactCount(site.attributes.organicKeywords)}</strong>
                        </span>
                      )}
                      <span>
                        反链数：<strong>{formatCompactCount(site.attributes.backlinksCount)}</strong>
                      </span>
                      {site.attributes.spamScore != null && (
                        <span className={site.attributes.spamScore >= 60 ? "font-medium text-destructive" : site.attributes.spamScore >= 40 ? "text-amber-600" : ""}>
                          垃圾分：<strong>{site.attributes.spamScore}</strong>
                        </span>
                      )}
                      {site.attributes.metricsUpdatedAt && (
                        <span className="text-muted-foreground">更新于 {shortDate(site.attributes.metricsUpdatedAt)}</span>
                      )}
                      {site.attributes.metricsFlags?.length ? (
                        <span className="text-amber-600">
                          提示：{site.attributes.metricsFlags.map(metricsFlagLabel).join("、")}
                        </span>
                      ) : null}
                    </div>
                  )}
                  {site.attributes.requiredFields?.length ? <p className="mt-2 text-xs">必填：{site.attributes.requiredFields.join("、")}</p> : null}
                  {site.attributes.linkPlacement && <p className="mt-1 text-xs">链接位置：{site.attributes.linkPlacement}</p>}
                  {site.attributes.submitUrl && (
                    <p className="mt-1 text-xs">
                      提交入口：<ExternalLink url={site.attributes.submitUrl}>{site.attributes.submitUrl}</ExternalLink>
                    </p>
                  )}
                  {site.blockCode && (
                    <p className="mt-2 text-destructive">
                      {meta?.blockCodes[site.blockCode] ?? site.blockCode}：{site.blockReason}
                    </p>
                  )}
                  {site.reference && (
                    <p className="mt-2 text-xs text-muted-foreground">
                      参考外链：{site.reference.anchorText ? `「${site.reference.anchorText}」→ ` : ""}
                      {site.reference.targetUrl}
                    </p>
                  )}
                </div>
                <div className="rounded-lg border p-3">
                  <p className="mb-2 text-xs font-medium text-muted-foreground">站点账号</p>
                  {data?.account.email ? (
                    <div className="space-y-1.5">
                      <p>
                        {data.account.method === "google" ? "Google 登录" : "邮箱注册"} · {data.account.email}
                        <br />
                        <span className="text-xs text-muted-foreground">
                          {data.account.status === "verified" ? "已验证可登录" : data.account.status === "rejected" ? "登录被拒" : "未验证"}
                          {data.account.hasPassword ? " · 密码已加密保存" : ""}
                        </span>
                      </p>
                      {data.account.note && (
                        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                          备注：{data.account.note}
                        </p>
                      )}
                      {data.account.hasPassword && (
                        <div className="space-y-1.5 pt-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={passwordLoading}
                              onClick={() => void toggleRevealPassword()}
                            >
                              {revealedPassword !== null ? <EyeOff data-icon="inline-start" /> : <Eye data-icon="inline-start" />}
                              {revealedPassword !== null ? "隐藏密码" : "显示密码"}
                            </Button>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={passwordLoading}
                              onClick={() => void copyAccountPassword()}
                            >
                              {passwordCopied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}
                              {passwordCopied ? "已复制" : "复制密码"}
                            </Button>
                          </div>
                          {revealedPassword !== null && (
                            <code className="block rounded bg-muted px-2 py-1 font-mono text-xs select-all [overflow-wrap:anywhere]">
                              {revealedPassword}
                            </code>
                          )}
                        </div>
                      )}
                    </div>
                  ) : (
                    <p className="text-muted-foreground">尚无账号</p>
                  )}
                </div>
              </div>

              {canManage && data?.recipe && (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm">
                  <span className="font-medium">可回放流程</span>
                  <Badge variant={data.recipe.status === "active" ? "default" : "outline"}>
                    {{ active: "使用中", disabled: "已停用", stale: "已失效，等待重新学习" }[data.recipe.status]}
                  </Badge>
                  <span className="text-xs text-muted-foreground">
                    {data.recipe.steps.length} 步 · 回放成功 {data.recipe.successCount} 次 · 需 Agent 接手 {data.recipe.failureCount} 次 · 记录于 {shortDate(data.recipe.createdAt)}
                  </span>
                  {data.recipe.status !== "stale" && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="ml-auto"
                      disabled={busy}
                      onClick={() => void run(() => send(`sites/${encodeURIComponent(host)}/recipe`, { status: data.recipe!.status === "active" ? "disabled" : "active" }))}
                    >
                      {data.recipe.status === "active" ? "停用回放" : "启用回放"}
                    </Button>
                  )}
                </div>
              )}
              {!canManage && data?.hasRecipe && (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[#cde6f7] bg-[#f4fbff] px-3 py-2 text-xs text-[#0b2545]">
                  <Badge variant="secondary">支持自动加速</Badge>
                  <span>该站点已内置平台自动化发链流程，发布时将自动应用。</span>
                </div>
              )}

              <div>
                <p className="mb-2 text-sm font-medium">该站点的任务</p>
                <div className="max-h-72 overflow-y-auto rounded-lg border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>类型</TableHead>
                        <TableHead>项目</TableHead>
                        <TableHead>状态</TableHead>
                        <TableHead>原因</TableHead>
                        <TableHead className="text-right">更新</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {jobs.data?.records.map((job) => (
                        <TableRow key={job.id} className="cursor-pointer" onClick={() => onOpenJob(job.id)}>
                          <TableCell>{job.kind === "explore" ? "探索" : "发布"}</TableCell>
                          <TableCell>{job.projectName ?? "—"}</TableCell>
                          <TableCell>
                            <StatusBadge status={job.status} />
                          </TableCell>
                          <TableCell className="max-w-72 text-xs text-muted-foreground">
                            {job.resultUrl ? <ExternalLink url={job.resultUrl} singleLine>{job.reason ?? job.resultUrl}</ExternalLink> : <span className="block truncate">{job.reason ?? job.stage}</span>}
                          </TableCell>
                          <TableCell className="text-right text-xs">{shortDate(jobDisplayTime(job))}</TableCell>
                        </TableRow>
                      ))}
                      {jobs.data && !jobs.data.records.length && (
                        <TableRow>
                          <TableCell colSpan={5} className="py-6 text-center text-muted-foreground">
                            暂无任务
                          </TableCell>
                        </TableRow>
                      )}
                    </TableBody>
                  </Table>
                </div>
              </div>
            </TabsContent>

            {canManage && (
              <TabsContent value="settings" className="mt-3 flex flex-col gap-4">
                {data && (
                  <PlaybookEditor
                    key={`${data.playbook?.version ?? 0}:${site.entryUrl}:${site.status}`}
                    host={host}
                    site={site}
                    playbook={data.playbook}
                    versions={data.versions}
                    busy={busy}
                    run={run}
                    setError={setError}
                  />
                )}
                <MarkEditor key={`${site.status}:${site.blockCode}:${site.blockReason}:${site.linkType}:${meta ? "ready" : "loading"}`} host={host} site={site} meta={meta} busy={busy} run={run} />
                <SiteTagEditor host={host} tags={site.tags} onChanged={() => { void detail.refresh(); onChanged(); }} />
              </TabsContent>
            )}
          </Tabs>
        )}

        <DialogFooter>
          {busy && <LoaderCircle className="animate-spin" />}
          {canManage && (
            <Button variant="outline" onClick={() => onCreateBatch("explore", [host])}>
              <Compass data-icon="inline-start" />
              探索该站点
            </Button>
          )}
          <Button onClick={() => onCreateBatch("publish", [host])}>
            <Send data-icon="inline-start" />
            发布到该站点
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const selectClass = "h-8 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50";

/** Lets a person override what the agent concluded: usable / blocked (with a reason) / not supported / not explored yet. */
function MarkEditor({ host, site, meta, busy, run }: { host: string; site: Site; meta: Meta | null; busy: boolean; run: (task: () => Promise<unknown>) => Promise<void> }) {
  const [status, setStatus] = useState<string>(site.status);
  const [code, setCode] = useState<string>(site.blockCode ?? "other");
  const [reason, setReason] = useState(site.blockReason ?? "");
  const [linkType, setLinkType] = useState(site.linkType ?? "");
  const blocked = status === "blocked" || status === "unsupported";
  const dirty = status !== site.status || linkType !== (site.linkType ?? "") || (blocked && (code !== (site.blockCode ?? "other") || reason !== (site.blockReason ?? "")));
  return (
    <div className="rounded-lg border p-3">
      <p className="mb-2 text-sm font-medium">站点标记</p>
      <p className="mb-3 text-xs text-muted-foreground">
        标记为「无法发送」或「不支持」后，批量发送会自动跳过这个站点；你在这里单独选项目测试发送时不受影响。你更了解站点时可以直接改。
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <select className={selectClass} value={status} onChange={(e) => setStatus(e.target.value)} aria-label="站点状态">
          <option value="workable">可发送</option>
          <option value="unexplored">未探索</option>
          <option value="blocked">无法发送</option>
          <option value="unsupported">不支持</option>
        </select>
        {blocked && (
          <select className={selectClass} value={code} onChange={(e) => setCode(e.target.value)} aria-label="无法发送原因">
            {Object.entries(meta?.blockCodes ?? {}).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        )}
        <select className={selectClass} value={linkType} onChange={(e) => setLinkType(e.target.value)} aria-label="外链类型">
          <option value="">外链类型：未判定</option>
          {(meta?.linkTypes ?? []).map((type) => (
            <option key={type} value={type}>
              {type}
            </option>
          ))}
        </select>
      </div>
      {blocked && <Input className="mt-2" placeholder="原因说明（会显示在站点列表里，也会提供给 AI）" value={reason} onChange={(e) => setReason(e.target.value)} />}
      <Button
        className="mt-2"
        size="sm"
        disabled={busy || !dirty}
        onClick={() =>
          void run(() =>
            send(
              `sites/${encodeURIComponent(host)}`,
              {
                status,
                linkType: linkType || null,
                blockCode: blocked ? code : null,
                blockReason: blocked ? reason || null : null,
              },
              "PATCH",
            ),
          )
        }
      >
        保存标记
      </Button>
    </div>
  );
}

function PlaybookEditor({
  host,
  site,
  playbook,
  versions,
  busy,
  run,
  setError,
}: {
  host: string;
  site: Site;
  playbook: Playbook | null;
  versions: Playbook[];
  busy: boolean;
  run: (task: () => Promise<unknown>) => Promise<void>;
  setError: (message: string | null) => void;
}) {
  const [guidance, setGuidance] = useState(playbook?.humanGuidance ?? "");
  const [aiNotes, setAiNotes] = useState(playbook?.aiNotes ?? "");
  const [entryUrl, setEntryUrl] = useState(site.entryUrl);
  const [showVersions, setShowVersions] = useState(false);
  const dirty = guidance !== (playbook?.humanGuidance ?? "") || aiNotes !== (playbook?.aiNotes ?? "");
  const savePlaybook = (retry: boolean) =>
    run(async () => {
      const result = await send<{ playbook: Playbook; retried: number }>(`sites/${encodeURIComponent(host)}/playbook`, { humanGuidance: guidance, aiNotes, retry, changeNote: "人工修改笔记" }, "PUT");
      if (retry && !result.retried) setError("已保存。该站点没有可重试的任务，可以直接发起探索。");
    });
  return (
    <>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="guidance">人工指导（最高优先级）</FieldLabel>
          <Textarea id="guidance" rows={4} value={guidance} onChange={(e) => setGuidance(e.target.value)} placeholder="例如：评论框在文章底部，需要先点 “Leave a reply”；Website 字段填落地页；不要用 Google 登录，改用邮箱注册。" />
          <FieldDescription>AI 每次执行都必须遵循这里的内容，AI 更新笔记时不会改动它。</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="ai-notes">
            发送流程笔记
            {playbook && (
              <span className="font-normal text-muted-foreground">
                （v{playbook.version} · {authorLabel[playbook.author]} · {shortDate(playbook.createdAt)}）
              </span>
            )}
          </FieldLabel>
          <Textarea id="ai-notes" rows={10} className="font-mono text-xs" value={aiNotes} onChange={(e) => setAiNotes(e.target.value)} placeholder="AI 探索或发布后会自动写入，你也可以直接修改。" />
          <FieldDescription>连接公共外链库时会分享通用操作笔记。请写字段名和操作步骤，项目名、网址、账号和真实正文请留在项目里。</FieldDescription>
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={busy || !dirty} onClick={() => void savePlaybook(false)}>
            <Save data-icon="inline-start" />
            保存笔记
          </Button>
          <Button size="sm" variant="secondary" disabled={busy || (!dirty && site.status !== "blocked")} onClick={() => void savePlaybook(true)}>
            <RotateCcw data-icon="inline-start" />
            保存并按新指导重试
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setShowVersions((v) => !v)}>
            <History data-icon="inline-start" />
            历史版本（{versions.length}）
          </Button>
        </div>
        {showVersions && (
          <div className="max-h-56 overflow-y-auto rounded-lg border text-xs">
            {versions.map((version) => (
              <button
                key={version.id}
                type="button"
                className="flex w-full items-center justify-between gap-2 border-b px-3 py-2 text-left hover:bg-muted"
                onClick={() => {
                  setAiNotes(version.aiNotes);
                  setGuidance(version.humanGuidance);
                }}
              >
                <span>
                  v{version.version} · {authorLabel[version.author]} · {version.changeNote ?? ""}
                </span>
                <span className="text-muted-foreground">{shortDate(version.createdAt)}</span>
              </button>
            ))}
          </div>
        )}
      </FieldGroup>
      <Field orientation="horizontal" className="items-end">
        <div className="flex-1">
          <FieldLabel htmlFor="entry-url">入口地址</FieldLabel>
          <Input id="entry-url" value={entryUrl} onChange={(e) => setEntryUrl(e.target.value)} />
        </div>
        <Button size="sm" variant="outline" disabled={busy || entryUrl === site.entryUrl} onClick={() => void run(() => send(`sites/${encodeURIComponent(host)}`, { entryUrl }, "PATCH"))}>
          更新入口
        </Button>
      </Field>
    </>
  );
}
