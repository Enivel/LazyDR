import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { apiRequest, errorResult, okResult } from "../client.js";

export function registerArticleTools(server: McpServer) {
  server.tool(
    "list_article_channels",
    "列出可用的长期发文阵地（高 DR 博客/专栏渠道）及其当前统计。",
    {},
    async () => {
      try {
        const data = await apiRequest("GET", "/api/publish/article-channels");
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "list_articles",
    "分页查询文章库及各平台分发记录。",
    {
      page: z.number().int().min(1).default(1).describe("页码"),
      pageSize: z.number().int().min(1).max(100).default(20).describe("每页条数"),
      search: z.string().optional().describe("按标题或内容搜索"),
      projectId: z.string().optional().describe("按项目 ID 筛选"),
    },
    async ({ page, pageSize, search, projectId }) => {
      try {
        const data = await apiRequest("GET", "/api/publish/articles", {
          query: { page, pageSize, search, projectId },
        });
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "create_article",
    "创建一篇待分发文章。支持直接传本地 Markdown 文件路径（filePath，自动解析 Frontmatter）、原始 markdown 文本或结构化字段；如传入 platforms 会立即创建分发任务。",
    {
      filePath: z.string().optional().describe("本地 Markdown 文件路径（含 YAML Frontmatter 时会自动提取标题、标签、摘要等）"),
      markdown: z.string().max(200_000).optional().describe("原始 Markdown 文本"),
      projectId: z.string().optional().describe("关联的项目 ID"),
      title: z.string().max(300).optional().describe("文章标题（传入 markdown/filePath 时可省略）"),
      slug: z.string().max(160).optional().describe("URL slug"),
      summary: z.string().max(1000).optional().describe("摘要"),
      bodyMarkdown: z.string().max(200_000).optional().describe("正文 Markdown"),
      tags: z.array(z.string()).max(12).optional().describe("标签列表"),
      coverImageUrl: z.string().url().optional().describe("封面图 URL"),
      canonicalUrl: z.string().url().optional().describe("Canonical URL"),
      targetUrl: z.string().url().optional().describe("文内重点引流目标 URL"),
      platforms: z.array(z.string()).max(50).optional().describe("可选：创建后立即分发到的阵地域名列表"),
      publishMode: z.enum(["publish", "draft"]).default("publish").describe("发布模式：publish 直接发布，draft 存为草稿"),
      skipHuman: z.boolean().default(false).describe("是否开启无人值守"),
    },
    async ({ filePath, markdown, ...rest }) => {
      try {
        let resolvedMarkdown = markdown;
        if (!resolvedMarkdown && filePath) {
          const absPath = resolve(filePath);
          if (!existsSync(absPath)) {
            throw new Error(`找不到本地 Markdown 文件：${absPath}`);
          }
          resolvedMarkdown = readFileSync(absPath, "utf8");
        }
        const data = await apiRequest("POST", "/api/publish/articles", {
          body: {
            ...rest,
            markdown: resolvedMarkdown,
          },
        });
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "publish_article",
    "将已有文章分发到一个或多个长期发文阵地。",
    {
      articleId: z.string().min(1).describe("文章 ID"),
      platforms: z.array(z.string().min(1)).min(1).max(50).describe("目标阵地域名列表（可先调 list_article_channels 查看）"),
      publishMode: z.enum(["publish", "draft"]).default("publish").describe("发布模式：publish 或 draft"),
      skipHuman: z.boolean().default(false).describe("是否开启无人值守"),
    },
    async ({ articleId, platforms, publishMode, skipHuman }) => {
      try {
        const data = await apiRequest("POST", `/api/publish/articles/${encodeURIComponent(articleId)}/publish`, {
          body: { platforms, publishMode, skipHuman },
        });
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
