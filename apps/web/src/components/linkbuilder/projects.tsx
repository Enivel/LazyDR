"use client";

import { useRef, useState } from "react";
import { ArrowUp, Camera, Globe2, Image as ImageIcon, LoaderCircle, Pencil, Plus, RefreshCw, Sparkles, Trash2, Upload, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  isCloudSaasMode, send, shortDate,
  type JobStatus, type Project, type ProjectMediaConfig, type ProjectMediaItem, type ProjectMediaKind, type ProjectWithCounts,
} from "./api";
import { ErrorNotice, ExternalLink, StatusBadge, useResource } from "./common";

export function getProjectMedia(project: Project | null | undefined): { logo: ProjectMediaItem | null; screenshots: ProjectMediaItem[] } {
  const raw = (project?.assets as { media?: ProjectMediaConfig } | null | undefined)?.media;
  return {
    logo: raw?.logo ?? null,
    screenshots: Array.isArray(raw?.screenshots) ? raw.screenshots : [],
  };
}

export function mediaUrl(item: ProjectMediaItem) {
  return `/api/publish/media/${encodeURIComponent(item.fileName)}?v=${encodeURIComponent(item.updatedAt)}`;
}

export function ProjectAvatar({ project, className = "size-6" }: { project: Project; className?: string }) {
  const media = getProjectMedia(project);
  if (media.logo) {
    return (
      <img
        src={mediaUrl(media.logo)}
        alt={project.name}
        className={`${className} shrink-0 rounded border bg-muted/30 object-contain`}
      />
    );
  }
  const initial = project.name.trim().slice(0, 1).toUpperCase() || "P";
  return (
    <span className={`${className} inline-flex shrink-0 items-center justify-center rounded border bg-muted/50 text-[11px] font-semibold text-muted-foreground`}>
      {initial}
    </span>
  );
}

function mediaSourceText(item: ProjectMediaItem) {
  const src = item.source === "auto_capture"
    ? (item.label?.includes("分享图") ? "官网分享图" : item.label?.includes("截图") ? "自动截屏" : "自动抓取")
    : item.source === "upload"
      ? "本地上传"
      : "链接缓存";
  const dims = item.width && item.height ? `${item.width}×${item.height}` : "";
  return [src, dims].filter(Boolean).join(" · ");
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("读取本地图片失败"));
    reader.readAsDataURL(file);
  });
}

export function ProjectsPanel({ version, onChanged }: { version: number; onChanged: () => void }) {
  const projects = useResource<ProjectWithCounts[]>("projects", 10000, version);
  const [editing, setEditing] = useState<ProjectWithCounts | "new" | null>(null);
  const [deleting, setDeleting] = useState<ProjectWithCounts | null>(null);
  const [viewing, setViewing] = useState<ProjectWithCounts | null>(null);
  return (
    <section className="rounded-xl border bg-card">
      <div className="flex items-center justify-between border-b p-4">
        <p className="text-sm text-muted-foreground">项目资料用于生成发布内容；落地页就是外链指向的地址。</p>
        <Button size="sm" onClick={() => setEditing("new")}>
          <Plus data-icon="inline-start" />
          新建项目
        </Button>
      </div>
      <div className="p-4 pb-0">
        <ErrorNotice message={projects.error} />
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>项目</TableHead>
            <TableHead>落地页</TableHead>
            <TableHead>资料</TableHead>
            <TableHead className="text-right">已发成功站点</TableHead>
            <TableHead className="text-right">无法发送 / 失败</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {projects.data?.map((project) => {
            const media = getProjectMedia(project);
            const mediaSummary = media.logo || media.screenshots.length > 0
              ? [
                  media.logo ? "有 Logo" : "缺 Logo",
                  media.screenshots.length > 0 ? `${media.screenshots.length} 张截图` : "缺截图",
                ].join(" · ")
              : project.imageUrl ? "有图片 URL" : "缺图片";
            return (
              <TableRow key={project.id}>
                <TableCell className="font-medium">
                  <div className="flex items-center gap-2">
                    {media.logo ? (
                      <img
                        src={mediaUrl(media.logo)}
                        alt={project.name}
                        className="size-6 shrink-0 rounded border bg-muted/30 object-contain"
                      />
                    ) : null}
                    <span>{project.name}</span>
                  </div>
                </TableCell>
                <TableCell className="max-w-64 truncate">
                  <ExternalLink url={project.landingPageUrl}>{project.landingPageUrl}</ExternalLink>
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {[project.projectSummary ? "有简介" : "缺简介", project.senderEmail ? "有邮箱" : "缺邮箱", mediaSummary].join(" · ")}
                </TableCell>
                <TableCell className="text-right">
                  <Button size="sm" variant="ghost" onClick={() => setViewing(project)}>
                    <Globe2 data-icon="inline-start" />
                    上线 {project.counts.live ?? 0} · 待上线 {(project.counts.submitted ?? 0) + (project.counts.uncertain ?? 0)}
                  </Button>
                </TableCell>
                <TableCell className="text-right">
                  {project.counts.blocked ?? 0} / {project.counts.failed ?? 0}
                </TableCell>
                <TableCell className="text-right">
                  <Button size="icon-sm" variant="ghost" aria-label={`编辑 ${project.name}`} onClick={() => setEditing(project)}>
                    <Pencil />
                  </Button>
                  <Button size="icon-sm" variant="ghost" aria-label={`删除 ${project.name}`} onClick={() => setDeleting(project)}>
                    <Trash2 />
                  </Button>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {viewing && <PostedSitesDialog project={viewing} onClose={() => setViewing(null)} />}
      {deleting && (
        <DeleteProjectDialog
          project={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            setDeleting(null);
            void projects.refresh();
            onChanged();
          }}
        />
      )}
      {editing && (
        <ProjectDialog
          project={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void projects.refresh();
            onChanged();
          }}
        />
      )}
    </section>
  );
}

const lines = (value: string) => value.split("\n").map((line) => line.trim()).filter(Boolean);
const listOf = (value: unknown) => (Array.isArray(value) ? value.map(String).join("\n") : "");

export function ProjectDialog({ project, onClose, onSaved }: { project: ProjectWithCounts | null; onClose: () => void; onSaved: (saved?: Project) => void }) {
  const cloud = isCloudSaasMode();
  const assets = project?.assets ?? {};
  const initialMedia = getProjectMedia(project);
  const [form, setForm] = useState({
    name: project?.name ?? "",
    landingPageUrl: project?.landingPageUrl ?? "",
    tagline: typeof assets.tagline === "string" ? assets.tagline : "",
    projectSummary: project?.projectSummary ?? "",
    senderEmail: project?.senderEmail ?? "",
    imageUrl: project?.imageUrl ?? "",
    autoDailyPublish: Boolean(assets.autoDailyPublish),
    dailyPublishLimit: typeof assets.dailyPublishLimit === "number" && assets.dailyPublishLimit > 0 ? String(assets.dailyPublishLimit) : "",
    anchorTexts: listOf(assets.anchorTexts),
    keywords: listOf(assets.keywords),
    competitors: listOf(assets.competitors),
  });
  const [logo, setLogo] = useState<ProjectMediaItem | null>(initialMedia.logo);
  const [screenshots, setScreenshots] = useState<ProjectMediaItem[]>(initialMedia.screenshots);
  const [busy, setBusy] = useState<"save" | "generate" | "capture_all" | "capture_logo" | "capture_shot" | "upload" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const logoInputRef = useRef<HTMLInputElement | null>(null);
  const shotInputRef = useRef<HTMLInputElement | null>(null);
  const replaceShotIndexRef = useRef<number | null>(null);

  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm((prev) => ({ ...prev, [key]: e.target.value }));

  const generate = async () => {
    setBusy("generate");
    setError(null);
    try {
      const draft = await send<{
        tagline?: string;
        projectSummary: string;
        keywords: string[];
        anchorTexts: string[];
        imageUrl?: string | null;
        media?: { logo?: ProjectMediaItem | null; screenshots?: ProjectMediaItem[] };
      }>("projects/generate-profile", { url: form.landingPageUrl, name: form.name });
      setForm((prev) => ({
        ...prev,
        tagline: draft.tagline ?? prev.tagline,
        projectSummary: draft.projectSummary,
        keywords: draft.keywords.join("\n"),
        anchorTexts: draft.anchorTexts.join("\n"),
        imageUrl: prev.imageUrl || draft.imageUrl || "",
      }));
      if (detailsRef.current) detailsRef.current.open = true;
      if (draft.media?.logo && !logo) setLogo(draft.media.logo);
      if (draft.media?.screenshots?.length && screenshots.length === 0) setScreenshots(draft.media.screenshots);
    } catch (e) {
      setError(e instanceof Error ? e.message : "生成失败");
    } finally {
      setBusy(null);
    }
  };

  const captureMedia = async (mode: "all" | "logo" | "screenshot") => {
    if (!form.landingPageUrl) return;
    setBusy(mode === "all" ? "capture_all" : mode === "logo" ? "capture_logo" : "capture_shot");
    setError(null);
    try {
      const result = await send<{
        logo: ProjectMediaItem | null;
        screenshot: ProjectMediaItem | null;
        screenshots?: ProjectMediaItem[];
        ogImageUrl: string | null;
      }>(
        "projects/capture-media",
        {
          url: form.landingPageUrl,
          captureLogo: mode !== "screenshot",
          captureScreenshot: mode !== "logo",
          preferOgImage: true,
          persist: false,
        },
      );
      if (mode !== "screenshot" && result.logo) setLogo(result.logo);
      const capturedShots = result.screenshots?.length ? result.screenshots : (result.screenshot ? [result.screenshot] : []);
      if (mode !== "logo" && capturedShots.length > 0) {
        setScreenshots((prev) => [...capturedShots, ...prev.filter((s) => s.source !== "auto_capture")].slice(0, 6));
      }
      if (result.ogImageUrl || result.logo?.sourceUrl) {
        setForm((prev) => ({ ...prev, imageUrl: prev.imageUrl || result.ogImageUrl || result.logo?.sourceUrl || "" }));
      }
      if ((mode === "logo" && !result.logo) || (mode === "screenshot" && capturedShots.length === 0) || (mode === "all" && !result.logo && capturedShots.length === 0)) {
        setError("未能从目标网页抓取到有效图片，请尝试手动上传本地图片。");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "自动抓取图片失败");
    } finally {
      setBusy(null);
    }
  };

  const uploadLocalFile = async (file: File, kind: ProjectMediaKind, replaceIndex: number | null = null) => {
    setBusy("upload");
    setError(null);
    try {
      const dataUrl = await fileToDataUrl(file);
      const uploaded = await send<ProjectMediaItem>("projects/upload-media", {
        dataUrl,
        kind,
        label: file.name.slice(0, 80),
      });
      if (kind === "logo") {
        setLogo(uploaded);
      } else if (replaceIndex !== null) {
        setScreenshots((prev) => prev.map((item, idx) => (idx === replaceIndex ? uploaded : item)));
      } else {
        setScreenshots((prev) => [...prev, uploaded].slice(0, 6));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "上传图片失败");
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    const url = form.landingPageUrl.trim();
    if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) {
      setError("请填写以 https:// 或 http:// 开头的完整落地页网址。");
      return;
    }
    setBusy("save");
    setError(null);
    try {
      const parsedLimit = Number(form.dailyPublishLimit.trim());
      const dailyPublishLimit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? parsedLimit : (form.autoDailyPublish ? 15 : undefined);
      const body = {
        name: form.name.trim(),
        landingPageUrl: url,
        projectSummary: form.projectSummary || null,
        senderEmail: form.senderEmail.trim(),
        imageUrl: form.imageUrl,
        assets: {
          ...assets,
          tagline: form.tagline.trim() || undefined,
          autoDailyPublish: form.autoDailyPublish && Boolean(dailyPublishLimit),
          dailyPublishLimit,
          anchorTexts: lines(form.anchorTexts),
          keywords: lines(form.keywords),
          competitors: lines(form.competitors),
          media: {
            logo,
            screenshots,
          },
        },
      };
      onSaved(await (project ? send<Project>(`projects/${project.id}`, body, "PATCH") : send<Project>("projects", body)));
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败");
      setBusy(null);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[94vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{project ? `编辑项目 · ${project.name}` : "新建项目"}</DialogTitle>
          <DialogDescription>
            {cloud ? "建议使用英文介绍项目。名称、网址和项目资料可能公开发布。" : "发布内容使用英文，锚文本轮换使用。请只填写可公开的项目资料。"}
          </DialogDescription>
        </DialogHeader>
        <ErrorNotice message={error} />
        <FieldGroup className="gap-4">
          <Field>
            <FieldLabel htmlFor="p-name">项目名称 *</FieldLabel>
            <Input id="p-name" required placeholder="网站或产品名称" value={form.name} onChange={set("name")} />
          </Field>
          <Field>
            <FieldLabel htmlFor="p-url">落地页 *</FieldLabel>
            <div className="flex gap-2">
              <Input id="p-url" type="url" required value={form.landingPageUrl} onChange={set("landingPageUrl")} placeholder="https://" />
              {!cloud && (
                <Button variant="outline" disabled={!form.landingPageUrl || busy !== null} onClick={() => void generate()}>
                  {busy === "generate" ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : <Sparkles data-icon="inline-start" />}
                  AI 读取网站生成
                </Button>
              )}
            </div>
            <FieldDescription>
              {cloud ? "默认推广这个网址。云端暂不自动读取网站，可手填项目简介。" : "默认推广这个网址。可读取网站生成简介和锚文本，再检查后保存。"}
            </FieldDescription>
          </Field>
          <details ref={detailsRef} className="rounded-xl border">
            <summary className="cursor-pointer px-3.5 py-3 text-sm font-medium">
              公开简介、锚文本和联系邮箱 <span className="text-xs font-normal text-muted-foreground">选填</span>
            </summary>
            <FieldGroup className="gap-3 px-3.5 pb-3.5">
              <Field>
                <FieldLabel htmlFor="p-tagline">一句话定位（英文，目录站常用）</FieldLabel>
                <Input id="p-tagline" value={form.tagline} onChange={set("tagline")} placeholder="AI-powered tool for ..." />
              </Field>
              <Field>
                <FieldLabel htmlFor="p-summary">项目简介（英文）</FieldLabel>
                <Textarea id="p-summary" rows={5} value={form.projectSummary} onChange={set("projectSummary")} />
              </Field>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field>
                  <FieldLabel htmlFor="p-anchors">锚文本（每行一个）</FieldLabel>
                  <Textarea id="p-anchors" rows={4} value={form.anchorTexts} onChange={set("anchorTexts")} />
                </Field>
                <Field>
                  <FieldLabel htmlFor="p-keywords">关键词（每行一个）</FieldLabel>
                  <Textarea id="p-keywords" rows={4} value={form.keywords} onChange={set("keywords")} />
                </Field>
              </div>
              <Field>
                <FieldLabel htmlFor="p-competitors">同行竞品域名（每行一个，选填）</FieldLabel>
                <Textarea
                  id="p-competitors"
                  rows={3}
                  value={form.competitors}
                  onChange={set("competitors")}
                  placeholder="例如：smallpdf.com&#10;ilovepdf.com"
                />
                <FieldDescription>
                  用于自动挖掘同行业垂直外链来源；仅保存于本机项目资料，不会对外公开项目与竞品的对应关系。
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="p-email">项目联系邮箱</FieldLabel>
                <Input id="p-email" type="email" value={form.senderEmail} onChange={set("senderEmail")} />
                <FieldDescription>{cloud ? "使用可公开的邮箱，站点可能要求填写联系或注册邮箱。" : "仅在站点要求联系邮箱时使用，注册账号使用系统账号邮箱。"}</FieldDescription>
              </Field>
            </FieldGroup>
          </details>
          <details className="rounded-xl border">
            <summary className="cursor-pointer px-3.5 py-3 text-sm font-medium">
              图片素材 <span className="text-xs font-normal text-muted-foreground">
                {logo || screenshots.length || form.imageUrl ? [logo && "Logo", screenshots.length > 0 && `${screenshots.length} 张截图`, form.imageUrl && "图片链接"].filter(Boolean).join(" · ") : "选填"}
              </span>
            </summary>
            <div className="flex flex-col gap-3 rounded-lg border bg-muted/20 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-sm font-medium">项目图片素材（目录站上传用）</p>
                  <p className="text-xs text-muted-foreground">
                    {cloud ? "云端暂不支持自动抓取和上传素材，可保留已有素材或填写公开图片链接。" : "优先读取官网分享图，同时截取官网首屏并抓取 Logo。可随时上传替换，未配置时也会在自动提交前补齐。"}
                  </p>
                </div>
                {!cloud && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!form.landingPageUrl || busy !== null}
                    onClick={() => void captureMedia("all")}
                  >
                    {busy === "capture_all" ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : <Camera data-icon="inline-start" />}
                    自动抓取 Logo & 截图
                  </Button>
                )}
              </div>

              <input
                ref={logoInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/svg+xml,image/x-icon"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void uploadLocalFile(file, "logo");
                }}
              />
              <input
                ref={shotInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  const idx = replaceShotIndexRef.current;
                  replaceShotIndexRef.current = null;
                  e.target.value = "";
                  if (file) void uploadLocalFile(file, "screenshot", idx);
                }}
              />

              {(!cloud || logo || screenshots.length > 0) && (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-background p-3">
                    <div className="flex items-center gap-3">
                      <div className="flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-md border bg-muted/40">
                        {logo ? (
                          <img src={mediaUrl(logo)} alt="项目 Logo" className="size-full object-contain" />
                        ) : (
                          <ImageIcon className="size-5 text-muted-foreground" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-medium">项目 Logo（方形图标）</p>
                        <p className="text-xs text-muted-foreground">
                          {logo ? mediaSourceText(logo) : cloud ? "暂无已保存的 Logo" : "尚未设置（上传或抓取后自动转为 1:1 方形 PNG）"}
                        </p>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {!cloud && (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy !== null}
                            onClick={() => logoInputRef.current?.click()}
                          >
                            {busy === "upload" ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : <Upload data-icon="inline-start" />}
                            {logo ? "更换" : "上传"}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={!form.landingPageUrl || busy !== null}
                            onClick={() => void captureMedia("logo")}
                          >
                            {busy === "capture_logo" ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : <RefreshCw data-icon="inline-start" />}
                            抓取
                          </Button>
                        </>
                      )}
                      {logo && (
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          aria-label="移除 Logo"
                          disabled={busy !== null}
                          onClick={() => setLogo(null)}
                        >
                          <X />
                        </Button>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-col gap-2 rounded-md border bg-background p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <p className="text-sm font-medium">产品截图（{screenshots.length}/6）</p>
                        <p className="text-xs text-muted-foreground">第 1 张为主截图；目录站要求多张截图时按顺序上传。</p>
                      </div>
                      {!cloud && (
                        <div className="flex items-center gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy !== null || screenshots.length >= 6}
                            onClick={() => {
                              replaceShotIndexRef.current = null;
                              shotInputRef.current?.click();
                            }}
                          >
                            <Upload data-icon="inline-start" />
                            上传截图
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={!form.landingPageUrl || busy !== null}
                            onClick={() => void captureMedia("screenshot")}
                          >
                            {busy === "capture_shot" ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : <Camera data-icon="inline-start" />}
                            自动截屏
                          </Button>
                        </div>
                      )}
                    </div>

                    {screenshots.length > 0 ? (
                      <div className="grid gap-2.5 sm:grid-cols-2">
                        {screenshots.map((shot, idx) => (
                          <div key={shot.id} className="overflow-hidden rounded-md border bg-muted/20">
                            <div className="relative aspect-video w-full overflow-hidden bg-muted/40">
                              <img src={mediaUrl(shot)} alt={shot.label || `截图 ${idx + 1}`} className="size-full object-cover" />
                              {idx === 0 && (
                                <span className="absolute left-1.5 top-1.5 rounded bg-background/90 px-1.5 py-0.5 text-[10px] font-medium shadow-xs">
                                  主截图
                                </span>
                              )}
                            </div>
                            <div className="flex items-center justify-between gap-2 px-2 py-1.5">
                              <span className="truncate text-[11px] text-muted-foreground">{mediaSourceText(shot)}</span>
                              <div className="flex shrink-0 items-center gap-0.5">
                                {idx > 0 && (
                                  <Button
                                    type="button"
                                    size="icon-sm"
                                    variant="ghost"
                                    title="设为主截图"
                                    disabled={busy !== null}
                                    onClick={() => setScreenshots((prev) => [prev[idx], ...prev.filter((_, i) => i !== idx)])}
                                  >
                                    <ArrowUp className="size-3.5" />
                                  </Button>
                                )}
                                {!cloud && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    className="h-7 px-2 text-xs"
                                    disabled={busy !== null}
                                    onClick={() => {
                                      replaceShotIndexRef.current = idx;
                                      shotInputRef.current?.click();
                                    }}
                                  >
                                    替换
                                  </Button>
                                )}
                                <Button
                                  type="button"
                                  size="icon-sm"
                                  variant="ghost"
                                  aria-label="删除截图"
                                  disabled={busy !== null}
                                  onClick={() => setScreenshots((prev) => prev.filter((_, i) => i !== idx))}
                                >
                                  <X className="size-3.5" />
                                </Button>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="rounded border border-dashed py-4 text-center text-xs text-muted-foreground">
                        {cloud ? "暂无已保存的截图。" : "暂无截图，可自动截屏或上传本地图片。"}
                      </p>
                    )}
                  </div>
                </>
              )}
              <Field>
                <FieldLabel htmlFor="p-image">公开图片 URL（可选，供需填图片链接的站点使用）</FieldLabel>
                <Input id="p-image" value={form.imageUrl} onChange={set("imageUrl")} placeholder="https://example.com/og.png" />
              </Field>
            </div>
          </details>
          <details className="rounded-xl border">
            <summary className="cursor-pointer px-3.5 py-3 text-sm font-medium">
              每日自动发 <span className="text-xs font-normal text-muted-foreground">
                {cloud ? "云端仅保存偏好" : form.autoDailyPublish ? `已勾选 · 每轮 ${form.dailyPublishLimit || 15} 条` : "未开启"}
              </span>
            </summary>
            <div className="flex flex-col gap-2 rounded-lg border bg-muted/20 p-3">
              <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
                <input
                  type="checkbox"
                  checked={form.autoDailyPublish}
                  onChange={(e) => setForm((prev) => ({
                    ...prev,
                    autoDailyPublish: e.target.checked,
                    dailyPublishLimit: e.target.checked && !prev.dailyPublishLimit ? "15" : prev.dailyPublishLimit,
                  }))}
                />
                {cloud ? "保存自动发偏好（不启动云端调度）" : "开启每日自动发（无人值守，仍需人工验证时跳过）"}
              </label>
              <Field>
                <FieldLabel htmlFor="p-daily-limit">每轮发布目标（条）</FieldLabel>
                <Input
                  id="p-daily-limit"
                  type="number"
                  min={1}
                  max={500}
                  value={form.dailyPublishLimit}
                  onChange={set("dailyPublishLimit")}
                  placeholder="例如 15"
                />
                <FieldDescription>{cloud ? "云端仅保存偏好，发布请使用「一键发外链」。" : "按北京时间统计本轮已上线、待审、待核实与执行中的任务。默认时段为 22:00 至次日 09:00，可在项目内调整。"}</FieldDescription>
              </Field>
            </div>
          </details>
        </FieldGroup>
        <DialogFooter>
          <Button variant="outline" disabled={busy !== null} onClick={onClose}>
            取消
          </Button>
          <Button disabled={!form.name.trim() || !form.landingPageUrl.trim() || busy !== null} onClick={() => void save()}>
            {busy === "save" && <LoaderCircle data-icon="inline-start" className="animate-spin" />}
            {project ? "保存修改" : "创建项目"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type PostedSite = { jobId: string; sourceHost: string; status: JobStatus; resultUrl: string; at: string | null };

function PostedSitesDialog({ project, onClose }: { project: ProjectWithCounts; onClose: () => void }) {
  const sites = useResource<PostedSite[]>(`projects/${project.id}/sites`);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{project.name} · 已发成功的站点</DialogTitle>
          <DialogDescription>这些站点以后为该项目创建发布任务时会自动跳过。</DialogDescription>
        </DialogHeader>
        <ErrorNotice message={sites.error} />
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>站点</TableHead>
              <TableHead>状态</TableHead>
              <TableHead>外链所在页面</TableHead>
              <TableHead className="text-right">时间</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sites.data?.map((site) => (
              <TableRow key={site.jobId}>
                <TableCell className="font-medium">{site.sourceHost}</TableCell>
                <TableCell>
                  <StatusBadge status={site.status} />
                </TableCell>
                <TableCell className="max-w-80 truncate text-xs">
                  <ExternalLink url={site.resultUrl}>{site.resultUrl}</ExternalLink>
                </TableCell>
                <TableCell className="text-right text-xs text-muted-foreground">{shortDate(site.at)}</TableCell>
              </TableRow>
            ))}
            {sites.data && !sites.data.length && (
              <TableRow>
                <TableCell colSpan={4} className="py-8 text-center text-muted-foreground">
                  还没有发成功的站点
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </DialogContent>
    </Dialog>
  );
}

export function DeleteProjectDialog({ project, onClose, onDeleted }: { project: ProjectWithCounts; onClose: () => void; onDeleted: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const total = Object.values(project.counts).reduce((sum, count) => sum + (count ?? 0), 0);
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await send(`projects/${project.id}`, undefined, "DELETE");
      onDeleted();
    } catch (e) {
      setError(e instanceof Error ? e.message : "删除失败");
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>删除项目「{project.name}」？</DialogTitle>
          <DialogDescription>
            将同时删除该项目的 {total} 条发布任务和日志（包括已发成功的记录），之后无法再据此跳过已发站点。此操作不能撤销。
          </DialogDescription>
        </DialogHeader>
        <ErrorNotice message={error} />
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
            {busy && <LoaderCircle data-icon="inline-start" className="animate-spin" />}
            删除
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
