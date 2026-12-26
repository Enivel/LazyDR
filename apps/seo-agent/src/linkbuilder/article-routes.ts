import { existsSync } from "node:fs";
import { z } from "zod";
import { evidencePath } from "./agent.js";
import { parseFrontmatterMarkdown } from "./markdown.js";
import type { LinkStore } from "./store.js";
import { ARTICLE_PUBLISH_MODES, type Article } from "./types.js";

const webUrl = z.string().url().refine((value) => /^https?:/.test(value), "只支持 HTTP(S) 网址");
const optionalUrl = z.union([webUrl, z.literal("")]).nullish();

/**
 * 标准文章推送请求结构：
 * - 支持直接传结构化字段（title + bodyMarkdown）
 * - 也支持传原始 `markdown`（含 YAML Frontmatter），自动解析标题、标签、封面、Canonical 与正文
 */
const createArticleSchema = z.object({
  markdown: z.string().max(200_000).optional(),
  externalId: z.string().trim().max(160).nullish(),
  projectId: z.string().trim().max(80).nullish(),
  title: z.string().trim().max(300).optional(),
  slug: z.string().trim().max(160).nullish(),
  summary: z.string().trim().max(1000).nullish(),
  bodyMarkdown: z.string().max(200_000).optional(),
  tags: z.array(z.string().trim().min(1).max(60)).max(12).optional(),
  coverImageUrl: optionalUrl,
  canonicalUrl: optionalUrl,
  targetUrl: optionalUrl,
  platforms: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  publishMode: z.enum(ARTICLE_PUBLISH_MODES).default("publish"),
  skipHuman: z.boolean().default(false),
});

const dispatchSchema = z.object({
  platforms: z.array(z.string().trim().min(1).max(200)).min(1, "请至少选择一个阵地").max(50),
  publishMode: z.enum(ARTICLE_PUBLISH_MODES).default("publish"),
  skipHuman: z.boolean().default(false),
});

const channelPatchSchema = z.object({
  blogUrl: optionalUrl,
  editorUrl: optionalUrl,
});

export type ArticleRouteContext = {
  method: string;
  path: string[];
  url: URL;
  body: () => Promise<unknown>;
  reply: (status: number, body: unknown) => void;
};

/** 为文章的分发记录实时补充是否存在成果截图的标记 */
function attachScreenshots(article: Article): Article {
  return {
    ...article,
    publications: article.publications.map((pub) => ({
      ...pub,
      resultScreenshot: Boolean(pub.jobId && existsSync(evidencePath(pub.jobId, "result"))),
    })),
  };
}

/**
 * 文章阵地与一文多发接口（挂载在 /api/publish 下）：
 *   GET  articles · POST articles · POST articles/parse
 *   GET  articles/:id · DELETE articles/:id · POST articles/:id/publish
 *   GET  article-channels · PATCH article-channels/:host
 */
export async function handleArticleRoute(store: LinkStore, ctx: ArticleRouteContext): Promise<boolean> {
  const { method, path, url, reply } = ctx;
  const [resource, id, action] = path;

  if (resource === "articles") {
    if (method === "GET" && !id) {
      const result = store.listArticles({
        page: Number(url.searchParams.get("page")) || 1,
        pageSize: Number(url.searchParams.get("pageSize")) || 20,
        search: url.searchParams.get("search") ?? undefined,
        projectId: url.searchParams.get("projectId") ?? undefined,
      });
      return reply(200, {
        ...result,
        records: result.records.map(attachScreenshots),
        stats: store.getArticleStats(),
      }), true;
    }

    if (method === "POST" && id === "parse" && !action) {
      const input = z.object({ markdown: z.string().min(1).max(200_000) }).parse(await ctx.body());
      return reply(200, parseFrontmatterMarkdown(input.markdown)), true;
    }

    if (method === "POST" && !id) {
      const raw = createArticleSchema.parse(await ctx.body());
      const parsed = raw.markdown ? parseFrontmatterMarkdown(raw.markdown) : null;
      const title = (raw.title?.trim() || parsed?.title || "").trim();
      const bodyMarkdown = (raw.bodyMarkdown?.trim() || parsed?.bodyMarkdown || "").trim();
      const result = store.createArticle({
        externalId: raw.externalId,
        projectId: raw.projectId || null,
        title,
        slug: raw.slug || parsed?.slug || null,
        summary: raw.summary || parsed?.summary || null,
        bodyMarkdown,
        tags: raw.tags?.length ? raw.tags : (parsed?.tags ?? []),
        coverImageUrl: raw.coverImageUrl || parsed?.coverImageUrl || null,
        canonicalUrl: raw.canonicalUrl || parsed?.canonicalUrl || null,
        targetUrl: raw.targetUrl || parsed?.targetUrl || null,
        platforms: raw.platforms,
        publishMode: raw.publishMode,
        skipHuman: raw.skipHuman,
      });
      return reply(201, { ...result, article: attachScreenshots(result.article) }), true;
    }

    if (id && method === "GET" && !action) {
      const article = store.getArticle(id);
      if (!article) return reply(404, { error: "文章不存在" }), true;
      return reply(200, { article: attachScreenshots(article) }), true;
    }

    if (id && method === "DELETE" && !action) {
      store.deleteArticle(id);
      return reply(200, { deleted: true }), true;
    }

    if (id && method === "POST" && action === "publish") {
      const input = dispatchSchema.parse(await ctx.body());
      const dispatch = store.publishArticle(id, input.platforms, input.publishMode, input.skipHuman);
      const article = store.getArticle(id);
      return reply(200, { article: article ? attachScreenshots(article) : null, dispatch }), true;
    }
  }

  if (resource === "article-channels") {
    if (method === "GET" && !id) {
      return reply(200, { channels: store.listArticleChannels(), stats: store.getArticleStats() }), true;
    }
    if (id && method === "PATCH" && !action) {
      const input = channelPatchSchema.parse(await ctx.body());
      const channel = store.updateChannelUrls(id, {
        blogUrl: input.blogUrl === undefined ? undefined : input.blogUrl || null,
        editorUrl: input.editorUrl === undefined ? undefined : input.editorUrl || null,
      });
      return reply(200, { channel }), true;
    }
  }

  return false;
}
