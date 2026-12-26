"use client";

import { useState } from "react";
import {
  Camera,
  Code2,
  Copy,
  FileText,
  Globe,
  Plus,
  RefreshCw,
  Send,
  Settings2,
  Trash2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import {
  query,
  send,
  shortDate,
  type Article,
  type ArticleChannel,
  type ArticlePublication,
  type ArticlePublishMode,
  type ArticleStats,
  type Meta,
  type Page,
  type ProjectWithCounts,
} from "./api";
import { ErrorNotice, ExternalLink, Pager, StatusBadge, useResource } from "./common";
import { JobDialog } from "./jobs";
import { DetailsButton, DetailsTable, StatusDetail } from "./overflow-details";
import { SiteDialog } from "./site-dialog";

function savedDraft(pub: ArticlePublication) {
  return pub.status === "submitted" && (pub.publishMode === "draft" || pub.stage === "已存平台草稿");
}

function PublicationStatus({ pub }: { pub: ArticlePublication }) {
  if (savedDraft(pub)) return <Badge variant="secondary">已存平台草稿</Badge>;
  if (pub.status === "live") return <Badge variant="outline" className="text-emerald-700">已公开上线</Badge>;
  return <StatusBadge status={pub.status} />;
}

type ArticlesPage = Page<Article> & { stats: ArticleStats };
type ChannelsResponse = { channels: ArticleChannel[]; stats: ArticleStats };

const CURL_EXAMPLE = `curl -X POST http://localhost:4111/api/publish/articles \\
  -H "Content-Type: application/json" \\
  -d '{
    "title": "How to Preview and Clean Raw HTML Snippets in Seconds",
    "summary": "Practical guide to inspecting raw HTML without local setup.",
    "bodyMarkdown": "## Why instant HTML preview matters\\n\\nUsing an [online HTML viewer](https://preview.example) helps ...",
    "tags": ["html", "webdev", "frontend", "devtools"],
    "canonicalUrl": "https://preview.example/blog/preview-html",
    "coverImageUrl": "https://preview.example/og.png",
    "targetUrl": "https://preview.example",
    "platforms": ["dev.to", "hashnode.com", "blogger.com", "substack.com"],
    "publishMode": "publish"
  }'`;

const MD_PLACEHOLDER = `---
title: How to Preview Raw HTML Snippets Instantly
tags: [html, webdev, frontend, devtools]
canonicalUrl: https://preview.example/blog/preview-html
coverImageUrl: https://preview.example/og.png
targetUrl: https://preview.example
---

## Why instant HTML preview matters

Write your article in standard Markdown with contextual links like [PreviewPad](https://preview.example).
`;

/** 长期发文阵地与「一文多发」主工作视图 */
export function ArticlesHub({
  externalVersion = 0,
  runnerPaused = false,
  onNotify,
  onChanged,
}: {
  externalVersion?: number;
  runnerPaused?: boolean;
  onNotify?: (message: string) => void;
  onChanged?: () => void;
}) {
  const [tab, setTab] = useState<"articles" | "channels">("articles");
  const [version, setVersion] = useState(0);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [projectId, setProjectId] = useState("");
  const [pushOpen, setPushOpen] = useState(false);
  const [apiDocOpen, setApiDocOpen] = useState(false);
  const [activeArticleId, setActiveArticleId] = useState<string | null>(null);
  const [editingChannel, setEditingChannel] = useState<ArticleChannel | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [siteHost, setSiteHost] = useState<string | null>(null);

  const combinedVersion = version + externalVersion;
  const refresh = () => {
    setVersion((v) => v + 1);
    onChanged?.();
  };

  const articles = useResource<ArticlesPage>(
    `articles?${query({ page, pageSize: 20, search: search.trim() || undefined, projectId: projectId || undefined })}`,
    5000,
    combinedVersion,
  );
  const channelsRes = useResource<ChannelsResponse>("article-channels", 8000, combinedVersion);
  const projects = useResource<ProjectWithCounts[]>("projects", 0, combinedVersion);
  const meta = useResource<Meta>("meta", 0, combinedVersion);

  const stats = articles.data?.stats ?? channelsRes.data?.stats;
  const channels = channelsRes.data?.channels ?? [];

  const metrics = [
    { label: "文章总数", value: stats?.articleTotal ?? 0, tone: "" },
    { label: "已公开上线篇次", value: stats?.liveTotal ?? 0, tone: "text-emerald-600" },
    { label: "排队 / 执行中", value: stats?.activeTotal ?? 0, tone: "text-primary" },
    { label: "长期发文阵地", value: stats?.channelTotal ?? channels.length, tone: "" },
  ];

  return (
    <div className="flex flex-col gap-4">
      {/* 全局操作与后端聚合指标 */}
      <section className="rounded-xl border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-3">
          <div className="min-w-0">
            <p className="text-sm font-medium">一文多发与长期博客阵地</p>
            <p className="text-xs text-muted-foreground">
              可推送 Markdown 或 JSON 文章。公开发布后系统会核验上线结果，平台草稿仅保存到编辑器，不计入公开上线。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" onClick={refresh}>
              <RefreshCw data-icon="inline-start" />
              刷新
            </Button>
            <Button size="sm" variant="outline" onClick={() => setApiDocOpen(true)}>
              <Code2 data-icon="inline-start" />
              API 推送标准
            </Button>
            <Button size="sm" onClick={() => setPushOpen(true)}>
              <Plus data-icon="inline-start" />
              推送新文章
            </Button>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {metrics.map((m) => (
            <div key={m.label} className="rounded-lg bg-muted/30 px-3 py-2">
              <p className="text-xs text-muted-foreground">{m.label}</p>
              <p className={`text-2xl font-semibold tabular-nums ${m.tone}`}>{m.value}</p>
            </div>
          ))}
        </div>
      </section>

      <ErrorNotice message={articles.error ?? channelsRes.error} />

      <Tabs value={tab} onValueChange={(v) => setTab(v as "articles" | "channels")}>
        <TabsList>
          <TabsTrigger value="articles">
            <FileText data-icon="inline-start" className="size-3.5" />
            文章分发{stats ? ` (${stats.articleTotal})` : ""}
          </TabsTrigger>
          <TabsTrigger value="channels">
            <Globe data-icon="inline-start" className="size-3.5" />
            我的阵地{channels.length ? ` (${channels.length})` : ""}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="articles" className="mt-3">
          <section className="rounded-xl border bg-card">
            <header className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
              <span className="text-sm font-medium">
                已推送文章{articles.data ? `（共 ${articles.data.total} 篇）` : ""}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  value={search}
                  onChange={(e) => { setSearch(e.target.value); setPage(1); }}
                  placeholder="搜索标题、摘要或标签"
                  className="h-8 w-52 text-xs"
                />
                <select
                  aria-label="按项目筛选"
                  value={projectId}
                  onChange={(e) => { setProjectId(e.target.value); setPage(1); }}
                  className="h-8 rounded-md border bg-background px-2 text-xs"
                >
                  <option value="">全部项目</option>
                  {(projects.data ?? []).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
            </header>

            <DetailsTable>
              <TableHeader>
                <TableRow>
                  <TableHead>文章标题</TableHead>
                  <TableHead>关联项目</TableHead>
                  <TableHead>分发进度</TableHead>
                  <TableHead>目标阵地状态</TableHead>
                  <TableHead className="text-right">更新时间</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {articles.data?.records.map((art) => (
                  <TableRow
                    key={art.id}
                    className="cursor-pointer"
                    onClick={() => setActiveArticleId(art.id)}
                  >
                    <TableCell className="max-w-md">
                      <p className="truncate font-medium">{art.title}</p>
                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        {art.tags.slice(0, 4).map((t) => (
                          <Badge key={t} variant="secondary" className="px-1.5 py-0 text-[11px]">
                            {t}
                          </Badge>
                        ))}
                        <DetailsButton context={art.title} unit="标签" total={art.tags.length} visible={4}>
                          {() => (
                            <div className="flex flex-wrap gap-1.5">
                              {art.tags.map((tag) => (
                                <Badge key={tag} variant="secondary" className="h-auto max-w-full whitespace-normal">{tag}</Badge>
                              ))}
                            </div>
                          )}
                        </DetailsButton>
                        {art.canonicalUrl && (
                          <Badge variant="outline" className="px-1.5 py-0 text-[11px]">
                            Canonical
                          </Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {art.projectName ?? (art.targetUrl ? "指定链接" : "—")}
                    </TableCell>
                    <TableCell className="text-sm tabular-nums">
                      <span className={art.counts.live > 0 ? "font-medium text-emerald-600" : ""}>
                        {art.counts.live}
                      </span>
                      <span className="text-muted-foreground"> 次公开上线 · 共分发 {art.counts.total} 次</span>
                      {art.counts.drafted > 0 && (
                        <p className="text-xs text-muted-foreground">{art.counts.drafted} 个阵地已存草稿</p>
                      )}
                    </TableCell>
                    <TableCell className="max-w-sm">
                      <div className="flex flex-wrap gap-1">
                        {art.publications.slice(0, 5).map((pub) => (
                          <span
                            key={pub.id}
                            className="inline-flex items-center gap-1 rounded border bg-muted/30 px-1.5 py-0.5 text-[11px]"
                          >
                            <span>{pub.sourceHost}</span>
                            <PublicationStatus pub={pub} />
                          </span>
                        ))}
                        <DetailsButton context={art.title} unit="分发站点" total={art.publications.length} visible={5}>
                          {() => (
                            <ul className="divide-y">
                              {art.publications.map((pub) => (
                                <StatusDetail key={pub.id} name={pub.sourceHost}><PublicationStatus pub={pub} /></StatusDetail>
                              ))}
                            </ul>
                          )}
                        </DetailsButton>
                        {!art.publications.length && <span className="text-xs text-muted-foreground">未分发（仅存库）</span>}
                      </div>
                    </TableCell>
                    <TableCell className="text-right text-xs text-muted-foreground">
                      {shortDate(art.updatedAt)}
                    </TableCell>
                  </TableRow>
                ))}
                {articles.data && !articles.data.records.length && (
                  <TableRow>
                    <TableCell colSpan={5} className="py-12 text-center text-sm text-muted-foreground">
                      还没有推送过文章，点右上角「推送新文章」或通过 HTTP API 推入第一篇标准文章。
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </DetailsTable>
            {articles.data && articles.data.total > 0 && <Pager data={articles.data} onChange={setPage} />}
          </section>
        </TabsContent>

        <TabsContent value="channels" className="mt-3">
          <section className="rounded-xl border bg-card">
            <header className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
              <span className="text-sm font-medium">长期发文阵地（{channels.length} 个合规公开专栏平台）</span>
              <span className="text-xs text-muted-foreground">
                按准入规则已排除纯孤岛页与高门槛严审站；配置好「发文入口 URL」后可直达编辑器发稿
              </span>
            </header>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>阵地平台</TableHead>
                  <TableHead>自有专栏地址</TableHead>
                  <TableHead>直接发文入口</TableHead>
                  <TableHead>累计已上线</TableHead>
                  <TableHead>最近发文</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {channels.map((ch) => (
                  <TableRow key={ch.sourceHost}>
                    <TableCell>
                      <p className="font-medium">{ch.sourceHost}</p>
                      {ch.title && <p className="max-w-xs truncate text-xs text-muted-foreground">{ch.title}</p>}
                    </TableCell>
                    <TableCell className="max-w-52 text-xs">
                      {ch.blogUrl ? (
                        <ExternalLink url={ch.blogUrl} singleLine>{ch.blogUrl}</ExternalLink>
                      ) : (
                        <span className="text-muted-foreground">首次发稿后自动记录</span>
                      )}
                    </TableCell>
                    <TableCell className="max-w-52 text-xs">
                      <ExternalLink url={ch.editorUrl ?? ch.entryUrl} singleLine>
                        {ch.editorUrl ?? ch.entryUrl}
                      </ExternalLink>
                    </TableCell>
                    <TableCell className="text-sm tabular-nums">
                      <span className={ch.publishedCount > 0 ? "font-medium text-emerald-600" : "text-muted-foreground"}>
                        {ch.publishedCount} 篇
                      </span>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">{shortDate(ch.lastPublishedAt)}</TableCell>
                    <TableCell className="text-right">
                      <div className="inline-flex items-center gap-1">
                        <Button size="sm" variant="ghost" onClick={() => setEditingChannel(ch)}>
                          <Settings2 data-icon="inline-start" className="size-3.5" />
                          配置入口
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setSiteHost(ch.sourceHost)}>
                          笔记
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
                {!channels.length && (
                  <TableRow>
                    <TableCell colSpan={6} className="py-10 text-center text-sm text-muted-foreground">
                      暂无标记为「长期发文阵地」的站点
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </section>
        </TabsContent>
      </Tabs>

      {pushOpen && (
        <PushArticleDialog
          projects={projects.data ?? []}
          channels={channels}
          runnerPaused={runnerPaused}
          onClose={() => setPushOpen(false)}
          onCreated={(articleId, msg) => {
            setPushOpen(false);
            setActiveArticleId(articleId);
            onNotify?.(msg);
            refresh();
          }}
        />
      )}

      {activeArticleId && (
        <ArticleDetailDialog
          articleId={activeArticleId}
          channels={channels}
          version={combinedVersion}
          onClose={() => setActiveArticleId(null)}
          onOpenJob={setJobId}
          onNotify={(msg) => onNotify?.(msg)}
          onChanged={refresh}
        />
      )}

      {editingChannel && (
        <ChannelConfigDialog
          key={editingChannel.sourceHost}
          channel={editingChannel}
          onClose={() => setEditingChannel(null)}
          onSaved={() => {
            setEditingChannel(null);
            onNotify?.(`已保存 ${editingChannel.sourceHost} 的专栏入口配置`);
            refresh();
          }}
        />
      )}

      {apiDocOpen && <ApiSpecDialog onClose={() => setApiDocOpen(false)} />}

      {jobId && (
        <JobDialog
          id={jobId}
          meta={meta.data}
          onClose={() => setJobId(null)}
          onOpenSite={(host) => { setJobId(null); setSiteHost(host); }}
          onChanged={refresh}
        />
      )}

      {siteHost && (
        <SiteDialog
          host={siteHost}
          meta={meta.data}
          onClose={() => setSiteHost(null)}
          onCreateBatch={(kind, hosts) => {
            setSiteHost(null);
            if (kind === "explore") {
              void send("batches", { kind: "explore", hosts })
                .then(() => {
                  onNotify?.(`已发起 ${hosts.join(", ")} 的探索任务`);
                  refresh();
                })
                .catch((e) => onNotify?.(e instanceof Error ? e.message : "创建探索任务失败"));
            } else {
              setPushOpen(true);
            }
          }}
          onOpenJob={(id) => { setSiteHost(null); setJobId(id); }}
          onChanged={refresh}
        />
      )}
    </div>
  );
}

/** 推送标准新文章弹窗：支持表单填写或一键粘贴带 Frontmatter 的 Markdown */
function PushArticleDialog({
  projects,
  channels,
  runnerPaused,
  onClose,
  onCreated,
}: {
  projects: ProjectWithCounts[];
  channels: ArticleChannel[];
  runnerPaused: boolean;
  onClose: () => void;
  onCreated: (articleId: string, message: string) => void;
}) {
  const [inputMode, setInputMode] = useState<"form" | "markdown">("form");
  const [rawMarkdown, setRawMarkdown] = useState("");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [bodyMarkdown, setBodyMarkdown] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [coverImageUrl, setCoverImageUrl] = useState("");
  const [canonicalUrl, setCanonicalUrl] = useState("");
  const [projectId, setProjectId] = useState(projects[0]?.id ?? "");
  const [targetUrl, setTargetUrl] = useState(projects[0]?.landingPageUrl ?? "");
  const [publishMode, setPublishMode] = useState<ArticlePublishMode>("publish");
  const [skipHuman, setSkipHuman] = useState(false);
  const [selectedHosts, setSelectedHosts] = useState<string[]>(() =>
    channels.slice(0, 4).map((c) => c.sourceHost),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 切换关联项目时，自动同步默认核验目标链接
  const handleProjectChange = (nextId: string) => {
    setProjectId(nextId);
    const p = projects.find((item) => item.id === nextId);
    if (p) setTargetUrl(p.landingPageUrl);
  };

  const toggleHost = (host: string) => {
    setSelectedHosts((prev) => (prev.includes(host) ? prev.filter((h) => h !== host) : [...prev, host]));
  };

  /** 调用后端解析 Markdown Frontmatter 并一键回填表单 */
  const parseAndFill = async () => {
    if (!rawMarkdown.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const parsed = await send<{
        title: string;
        summary?: string;
        tags: string[];
        coverImageUrl?: string;
        canonicalUrl?: string;
        targetUrl?: string;
        bodyMarkdown: string;
      }>("articles/parse", { markdown: rawMarkdown });
      if (parsed.title) setTitle(parsed.title);
      if (parsed.summary) setSummary(parsed.summary);
      if (parsed.tags.length) setTagsText(parsed.tags.join(", "));
      if (parsed.coverImageUrl) setCoverImageUrl(parsed.coverImageUrl);
      if (parsed.canonicalUrl) setCanonicalUrl(parsed.canonicalUrl);
      if (parsed.targetUrl) setTargetUrl(parsed.targetUrl);
      setBodyMarkdown(parsed.bodyMarkdown);
      setInputMode("form");
    } catch (e) {
      setError(e instanceof Error ? e.message : "解析 Markdown 失败");
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const tags = tagsText
        .split(/[,，\n]/)
        .map((t) => t.trim())
        .filter(Boolean);
      const payload =
        inputMode === "markdown"
          ? {
              markdown: rawMarkdown,
              projectId: projectId || null,
              targetUrl: targetUrl.trim() || null,
              platforms: selectedHosts,
              publishMode,
              skipHuman,
            }
          : {
              title: title.trim(),
              summary: summary.trim() || null,
              bodyMarkdown: bodyMarkdown.trim(),
              tags,
              coverImageUrl: coverImageUrl.trim() || null,
              canonicalUrl: canonicalUrl.trim() || null,
              projectId: projectId || null,
              targetUrl: targetUrl.trim() || null,
              platforms: selectedHosts,
              publishMode,
              skipHuman,
            };
      const res = await send<{ article: Article; dispatch?: { created: number } }>("articles", payload);
      const createdCount = res.dispatch?.created ?? 0;
      const msg = createdCount
        ? `已推送文章《${res.article.title.slice(0, 32)}》并加入 ${createdCount} 个阵地的${publishMode === "draft" ? "草稿保存" : "公开发布"}队列${runnerPaused ? "（当前执行器已暂停，点顶部「恢复执行」开始）" : ""}`
        : `已保存文章《${res.article.title.slice(0, 32)}》到文章库`;
      onCreated(res.article.id, msg);
    } catch (e) {
      setError(e instanceof Error ? e.message : "推送文章失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[94vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>推送新文章到长期阵地</DialogTitle>
          <DialogDescription>
            文章内容原样注入各平台（不改写你的正文与超链接），支持 Markdown 自动转富文本 HTML。
          </DialogDescription>
        </DialogHeader>

        <ErrorNotice message={error} />

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setInputMode("form")}
            className={`rounded-md px-3 py-1 text-xs font-medium transition ${
              inputMode === "form" ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground hover:text-foreground"
            }`}
          >
            标准表单
          </button>
          <button
            type="button"
            onClick={() => setInputMode("markdown")}
            className={`rounded-md px-3 py-1 text-xs font-medium transition ${
              inputMode === "markdown" ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground hover:text-foreground"
            }`}
          >
            粘贴 Markdown（含 Frontmatter）
          </button>
        </div>

        {inputMode === "markdown" ? (
          <div className="flex flex-col gap-2">
            <Textarea
              value={rawMarkdown}
              onChange={(e) => setRawMarkdown(e.target.value)}
              placeholder={MD_PLACEHOLDER}
              rows={12}
              className="font-mono text-xs"
            />
            <div className="flex justify-end">
              <Button size="sm" variant="outline" disabled={busy || !rawMarkdown.trim()} onClick={() => void parseAndFill()}>
                解析并预览字段
              </Button>
            </div>
          </div>
        ) : (
          <div className="grid gap-3">
            <div className="grid gap-1.5">
              <label className="text-xs font-medium">文章标题 *</label>
              <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="如：How to Preview Raw HTML Snippets Instantly" />
            </div>
            <div className="grid gap-1.5">
              <label className="text-xs font-medium">正文（标准 Markdown，含 [锚文本](链接)）*</label>
              <Textarea
                value={bodyMarkdown}
                onChange={(e) => setBodyMarkdown(e.target.value)}
                rows={9}
                placeholder="## Heading&#10;&#10;Write your SEO article in Markdown..."
                className="font-mono text-xs"
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <label className="text-xs font-medium">标签（逗号分隔，自动按平台上限裁剪）</label>
                <Input value={tagsText} onChange={(e) => setTagsText(e.target.value)} placeholder="html, webdev, frontend, devtools" />
              </div>
              <div className="grid gap-1.5">
                <label className="text-xs font-medium">摘要 / 副标题（可选）</label>
                <Input value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="1~2 句话概述文章价值" />
              </div>
              <div className="grid gap-1.5">
                <label className="text-xs font-medium">Canonical URL（主站原文地址，防重复降权）</label>
                <Input value={canonicalUrl} onChange={(e) => setCanonicalUrl(e.target.value)} placeholder="https://preview.example/blog/..." />
              </div>
              <div className="grid gap-1.5">
                <label className="text-xs font-medium">封面图 URL（可选）</label>
                <Input value={coverImageUrl} onChange={(e) => setCoverImageUrl(e.target.value)} placeholder="https://preview.example/og.png" />
              </div>
            </div>
          </div>
        )}

        {/* 关联项目与核验配置 */}
        <div className="grid gap-3 rounded-lg border bg-muted/20 p-3 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <label className="text-xs font-medium">关联项目（可选）</label>
            <select
              value={projectId}
              onChange={(e) => handleProjectChange(e.target.value)}
              className="h-9 rounded-md border bg-background px-2.5 text-sm"
            >
              <option value="">不绑定项目</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}（{p.landingPageUrl}）
                </option>
              ))}
            </select>
          </div>
          <div className="grid gap-1.5">
            <label className="text-xs font-medium">核验目标外链 URL（自动高亮截图用）</label>
            <Input value={targetUrl} onChange={(e) => setTargetUrl(e.target.value)} placeholder="默认取项目落地页或正文首条链接" />
          </div>
        </div>

        {/* 选择分发阵地 */}
        <div className="rounded-lg border p-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium">
              选择分发阵地（已选 {selectedHosts.length} / {channels.length}，不选则仅存文章库）
            </span>
            <div className="flex items-center gap-2 text-xs">
              <button type="button" className="text-primary hover:underline" onClick={() => setSelectedHosts(channels.map((c) => c.sourceHost))}>
                全选
              </button>
              <button type="button" className="text-muted-foreground hover:underline" onClick={() => setSelectedHosts([])}>
                清空
              </button>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {channels.map((ch) => {
              const checked = selectedHosts.includes(ch.sourceHost);
              return (
                <label
                  key={ch.sourceHost}
                  className={`flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-2 text-xs transition ${
                    checked ? "border-primary bg-primary/5" : "hover:bg-muted/50"
                  }`}
                >
                  <input type="checkbox" checked={checked} onChange={() => toggleHost(ch.sourceHost)} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">{ch.sourceHost}</p>
                    <p className="text-[11px] text-muted-foreground">已发 {ch.publishedCount} 篇</p>
                  </div>
                </label>
              );
            })}
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-4 border-t pt-2.5 text-xs">
            <label className="flex items-center gap-1.5">
              <span>发布模式：</span>
              <select
                value={publishMode}
                onChange={(e) => setPublishMode(e.target.value as ArticlePublishMode)}
                className="h-7 rounded border bg-background px-2 text-xs"
              >
                <option value="publish">直接公开发布</option>
                <option value="draft">存平台草稿（不公开）</option>
              </select>
            </label>
            <label className="flex cursor-pointer items-center gap-1.5 text-muted-foreground">
              <input type="checkbox" checked={skipHuman} onChange={(e) => setSkipHuman(e.target.checked)} />
              无人值守（遇验证码自动跳过）
            </label>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button disabled={busy} onClick={() => void submit()}>
            <Send data-icon="inline-start" />
            {selectedHosts.length > 0 ? `${publishMode === "draft" ? "保存草稿到" : "公开发布到"} ${selectedHosts.length} 个阵地` : "仅保存到文章库"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 文章分发详情弹窗：查看各阵地发布状态、公开链接、成果截图与补发 */
function ArticleDetailDialog({
  articleId,
  channels,
  version,
  onClose,
  onOpenJob,
  onNotify,
  onChanged,
}: {
  articleId: string;
  channels: ArticleChannel[];
  version: number;
  onClose: () => void;
  onOpenJob: (jobId: string) => void;
  onNotify: (message: string) => void;
  onChanged: () => void;
}) {
  const detail = useResource<{ article: Article }>(`articles/${articleId}`, 4000, version);
  const article = detail.data?.article;
  const [extraHosts, setExtraHosts] = useState<string[]>([]);
  const [publishMode, setPublishMode] = useState<ArticlePublishMode>("publish");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showBody, setShowBody] = useState(false);

  const postedSet = new Set(
    (article?.publications ?? [])
      .filter((p) => ["queued", "running", "submitted", "live", "uncertain"].includes(p.status))
      .map((p) => p.sourceHost),
  );
  const availableChannels = channels.filter((c) => !postedSet.has(c.sourceHost));

  const dispatchMore = async (hosts: string[]) => {
    if (!hosts.length) return;
    const retries = article?.publications.filter(pub => pub.jobId && hosts.includes(pub.sourceHost)) ?? [];
    const changedMode = retries.filter(pub => pub.publishMode !== publishMode);
    const mode = publishMode === "draft" ? "保存平台草稿" : "公开发布";
    if (retries.length) {
      const warning = changedMode.length
        ? `${changedMode.map(pub => pub.sourceHost).join("、")} 的分发模式将改为「${mode}」。\n`
        : "";
      if (!window.confirm(`${warning}本次选择「${mode}」，涉及 ${hosts.length} 个阵地，其中 ${retries.length} 个已有任务。请先核实旧任务，避免重复提交。确定继续？`)) return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await send<{ dispatch: { created: number } }>(`articles/${articleId}/publish`, {
        platforms: hosts,
        publishMode,
      });
      setExtraHosts([]);
      await detail.refresh();
      onChanged();
      onNotify(res.dispatch.created ? `已加入 ${res.dispatch.created} 个阵地的分发队列，请查看各任务执行状态。` : "未新增任务，请检查是否已提交或阵地不可用。");
    } catch (e) {
      setError(e instanceof Error ? e.message : "分发失败");
    } finally {
      setBusy(false);
    }
  };

  const removeArticle = async () => {
    if (!window.confirm("删除文章库中的文章、分发记录及任务日志？此操作无法撤销，也不会删除平台上的文章或草稿。")) return;
    setBusy(true);
    try {
      await send(`articles/${articleId}`, undefined, "DELETE");
      onChanged();
      onNotify("已删除该文章及其分发记录");
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "删除失败");
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[94vh] overflow-y-auto sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>{article?.title ?? "文章详情"}</DialogTitle>
          <DialogDescription>
            {article?.projectName ? `关联项目：${article.projectName} · ` : ""}
            {article ? `公开上线 ${article.counts.live} 次 · 平台草稿 ${article.counts.drafted} 次 · 共分发 ${article.counts.total} 次 · 创建于 ${shortDate(article.createdAt)}` : ""}
          </DialogDescription>
        </DialogHeader>

        <ErrorNotice message={error ?? detail.error} />

        {article && (
          <div className="flex flex-col gap-4 text-sm">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {article.tags.map((t) => (
                <Badge key={t} variant="secondary">{t}</Badge>
              ))}
              {article.targetUrl && (
                <span>
                  核验外链：<ExternalLink url={article.targetUrl}>{article.targetUrl}</ExternalLink>
                </span>
              )}
              {article.canonicalUrl && (
                <span>
                  Canonical：<ExternalLink url={article.canonicalUrl}>{article.canonicalUrl}</ExternalLink>
                </span>
              )}
            </div>

            <div className="rounded-lg border">
              <div className="flex items-center justify-between border-b px-3 py-2">
                <span className="text-xs font-medium">各阵地分发状态 · 存入草稿后仍需在平台发布</span>
              </div>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>阵地</TableHead>
                    <TableHead>模式</TableHead>
                    <TableHead>状态</TableHead>
                    <TableHead>平台页面</TableHead>
                    <TableHead>超链接</TableHead>
                    <TableHead className="text-right">操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {article.publications.map((pub) => (
                    <TableRow key={pub.id}>
                      <TableCell className="font-medium">
                        <div className="flex items-center gap-1.5">
                          <span>{pub.sourceHost}</span>
                          {pub.resultScreenshot && (
                            <span title="已有成果截图" className="text-emerald-600">
                              <Camera className="size-3.5" />
                            </span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {pub.publishMode === "draft" ? "保存草稿" : "公开发布"}
                        {pub.jobId && pub.publishMode !== publishMode && !postedSet.has(pub.sourceHost) && (
                          <p className="mt-1 font-medium text-amber-700">本次选择与旧任务不同</p>
                        )}
                      </TableCell>
                      <TableCell>
                        <PublicationStatus pub={pub} />
                        {pub.stage && !savedDraft(pub) && <p className="mt-0.5 max-w-44 truncate text-[11px] text-muted-foreground">{pub.stage}</p>}
                      </TableCell>
                      <TableCell className="max-w-56 text-xs">
                        {pub.publishedUrl ? (
                          <div title={pub.publishedUrl}>
                            <ExternalLink url={pub.publishedUrl} singleLine>
                              {savedDraft(pub) ? "打开草稿" : pub.status === "live" ? "查看公开文章" : "查看平台页面"}
                            </ExternalLink>
                            <p className="truncate text-muted-foreground">{pub.publishedUrl}</p>
                          </div>
                        ) : (
                          <span className="text-muted-foreground">{savedDraft(pub) ? "未记录草稿地址，请到平台草稿箱查看" : "—"}</span>
                        )}
                      </TableCell>
                      <TableCell className="text-xs">
                        {savedDraft(pub) ? "未公开核验" : pub.linkRel ? <Badge variant={pub.linkRel === "dofollow" ? "default" : "outline"}>{pub.linkRel}</Badge> : "—"}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex items-center gap-1">
                          {pub.jobId && (
                            <Button size="sm" variant="ghost" onClick={() => onOpenJob(pub.jobId!)}>
                              详情/截图
                            </Button>
                          )}
                          {["failed", "blocked", "cancelled", "needs_human"].includes(pub.status) && (
                            <Button size="sm" variant="outline" disabled={busy} onClick={() => void dispatchMore([pub.sourceHost])}>
                              {pub.jobId && pub.publishMode !== publishMode ? "核对模式并重试" : publishMode === "draft" ? "重试存草稿" : "重试公开发布"}
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                  {!article.publications.length && (
                    <TableRow>
                      <TableCell colSpan={6} className="py-6 text-center text-xs text-muted-foreground">
                        尚未分发到任何阵地，可在下方勾选阵地一键下发
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>

            {availableChannels.length > 0 && (
              <div className="rounded-lg border bg-muted/20 p-3">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium">补发到更多长期阵地</span>
                  <div className="flex items-center gap-2">
                    <select
                      value={publishMode}
                      onChange={(e) => setPublishMode(e.target.value as ArticlePublishMode)}
                      className="h-7 rounded border bg-background px-2 text-xs"
                    >
                      <option value="publish">公开发布</option>
                      <option value="draft">存平台草稿</option>
                    </select>
                    <Button
                      size="sm"
                      disabled={busy || !extraHosts.length}
                      onClick={() => void dispatchMore(extraHosts)}
                    >
                      <Send data-icon="inline-start" className="size-3.5" />
                      {publishMode === "draft" ? "保存草稿" : "公开发布"} ({extraHosts.length})
                    </Button>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {availableChannels.map((ch) => {
                    const checked = extraHosts.includes(ch.sourceHost);
                    return (
                      <label
                        key={ch.sourceHost}
                        className={`flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs ${
                          checked ? "border-primary bg-primary/5 font-medium" : "bg-background"
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setExtraHosts((prev) =>
                              prev.includes(ch.sourceHost) ? prev.filter((h) => h !== ch.sourceHost) : [...prev, ch.sourceHost],
                            )
                          }
                        />
                        {ch.sourceHost}
                      </label>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="rounded-lg border p-3">
              <button
                type="button"
                className="text-xs font-medium text-muted-foreground hover:text-foreground"
                onClick={() => setShowBody((v) => !v)}
              >
                {showBody ? "收起原始 Markdown 正文 ▲" : `展开原始 Markdown 正文（${article.bodyMarkdown.length} 字）▼`}
              </button>
              {showBody && (
                <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-3 font-mono text-xs">
                  {article.bodyMarkdown}
                </pre>
              )}
            </div>
          </div>
        )}

        <DialogFooter className="sm:justify-between">
          <Button variant="ghost" className="text-destructive hover:text-destructive" disabled={busy} onClick={() => void removeArticle()}>
            <Trash2 data-icon="inline-start" />
            删除文章
          </Button>
          <Button variant="outline" onClick={onClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 阵地专栏入口配置弹窗 */
function ChannelConfigDialog({
  channel,
  onClose,
  onSaved,
}: {
  channel: ArticleChannel;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [blogUrl, setBlogUrl] = useState(channel.blogUrl ?? "");
  const [editorUrl, setEditorUrl] = useState(channel.editorUrl ?? channel.entryUrl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await send(
        `article-channels/${encodeURIComponent(channel.sourceHost)}`,
        { blogUrl: blogUrl.trim(), editorUrl: editorUrl.trim() },
        "PATCH",
      );
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>配置阵地入口 · {channel.sourceHost}</DialogTitle>
          <DialogDescription>
            填入该平台的自有专栏主页与直接新建文章页 URL，后续每次推送文章将直接打开编辑器发稿。
          </DialogDescription>
        </DialogHeader>
        <ErrorNotice message={error} />
        <div className="grid gap-3">
          <div className="grid gap-1.5">
            <label className="text-xs font-medium">自有专栏主页 URL（如 https://xxx.hashnode.dev）</label>
            <Input value={blogUrl} onChange={(e) => setBlogUrl(e.target.value)} placeholder="https://..." />
          </div>
          <div className="grid gap-1.5">
            <label className="text-xs font-medium">直接新建文章编辑器 URL（如 https://dev.to/new）</label>
            <Input value={editorUrl} onChange={(e) => setEditorUrl(e.target.value)} placeholder="https://..." />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>取消</Button>
          <Button disabled={busy} onClick={() => void save()}>保存</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 开放 HTTP API 推送标准说明弹窗 */
function ApiSpecDialog({ onClose }: { onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(CURL_EXAMPLE).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>标准文章 HTTP API 推送协议</DialogTitle>
          <DialogDescription>
            可以从外部写作脚本、Obsidian 插件或 Agent 推送文章。选择阵地后，publish 模式公开发布并核验，draft 模式仅保存平台草稿。
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 text-xs">
          <div className="rounded-lg border bg-muted/30 p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="font-medium">POST http://localhost:4111/api/publish/articles</span>
              <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void copy()}>
                <Copy data-icon="inline-start" className="size-3" />
                {copied ? "已复制" : "复制 curl"}
              </Button>
            </div>
            <pre className="overflow-x-auto whitespace-pre-wrap font-mono text-[11px] leading-relaxed">{CURL_EXAMPLE}</pre>
          </div>
          <div className="space-y-1 text-muted-foreground">
            <p>• 也支持直接传 <code className="rounded bg-muted px-1">{"{ \"markdown\": \"---\\ntitle: ...\\n---\\n正文\", \"platforms\": [...] }"}</code>，自动解析 YAML Frontmatter。</p>
            <p>• 可传 <code className="rounded bg-muted px-1">externalId</code> 作为幂等键，重复推送同一 ID 自动更新文章而不重复建稿。</p>
            <p>• 可用 <code className="rounded bg-muted px-1">GET /api/publish/article-channels</code> 查询当前所有合规长期阵地列表。</p>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
