import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { apiRequest, errorResult, okResult } from "../client.js";

type ProjectRecord = {
  id: string;
  name: string;
  landingPageUrl: string;
  projectSummary?: string | null;
  senderEmail?: string | null;
  imageUrl?: string | null;
  assets?: Record<string, unknown> | null;
};

type MediaItem = {
  id: string;
  kind: "logo" | "screenshot";
  fileName: string;
  mimeType: string;
  width?: number;
  height?: number;
  sizeBytes?: number;
  source: string;
  sourceUrl?: string | null;
  label?: string;
  updatedAt: string;
};

const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

const MAX_UPLOAD_FILE_BYTES = 10 * 1024 * 1024;

function readLocalImageAsDataUrl(filePath: string): string {
  const absPath = resolve(filePath);
  if (!existsSync(absPath)) {
    throw new Error(`找不到本地图片文件：${absPath}`);
  }
  const stat = statSync(absPath);
  if (!stat.isFile()) {
    throw new Error(`路径不是普通文件：${absPath}`);
  }
  if (stat.size > MAX_UPLOAD_FILE_BYTES) {
    throw new Error(`图片文件过大（${(stat.size / 1024 / 1024).toFixed(2)} MB），上限为 10 MB`);
  }
  const ext = extname(absPath).toLowerCase();
  const mime = EXT_TO_MIME[ext];
  if (!mime) {
    throw new Error(`不支持的图片格式 (${ext || "无后缀"})，请使用 PNG/JPG/WebP/GIF/SVG`);
  }
  const base64 = readFileSync(absPath).toString("base64");
  return `data:${mime};base64,${base64}`;
}

async function findProject(projectId: string): Promise<ProjectRecord> {
  const projects = await apiRequest<ProjectRecord[]>("GET", "/api/publish/projects");
  const found = projects.find((item) => item.id === projectId);
  if (!found) {
    throw new Error(`项目不存在：${projectId}`);
  }
  return found;
}

export function registerProjectTools(server: McpServer) {
  server.tool(
    "list_projects",
    "列出所有 SEO 外链项目，包含基础信息、已发布计数、今日配额与待人工处理数。",
    {},
    async () => {
      try {
        const data = await apiRequest("GET", "/api/publish/projects");
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "get_project_overview",
    "查询单个项目的详细资料、核心统计指标，以及可选的已发站点列表。",
    {
      projectId: z.string().min(1).describe("项目 ID"),
      includePostedSites: z.boolean().default(false).describe("是否一并返回已发布站点列表"),
    },
    async ({ projectId, includePostedSites }) => {
      try {
        const encoded = encodeURIComponent(projectId);
        const overview = await apiRequest("GET", `/api/publish/projects/${encoded}/overview`);
        if (!includePostedSites) return okResult(overview);
        const postedSites = await apiRequest("GET", `/api/publish/projects/${encoded}/sites`);
        return okResult({ overview, postedSites });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "generate_project_profile",
    "根据官网/落地页 URL 自动抓取并生成项目结构化资料（简介、卖点、分类、关键词等），适合创建项目前或补充资料时调用。",
    {
      url: z.string().url().describe("项目官网或落地页 URL（需为 http/https）"),
      name: z.string().max(120).optional().describe("可选的项目名称提示"),
    },
    async ({ url, name }) => {
      try {
        const data = await apiRequest("POST", "/api/publish/projects/generate-profile", {
          body: { url, name: name ?? "" },
          timeoutMs: 120_000,
        });
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "create_project",
    "创建新的 SEO 外链项目，可同时提交项目简介、发件邮箱、封面图 URL 与扩展素材（assets）。",
    {
      name: z.string().trim().min(1).max(120).describe("项目名称"),
      landingPageUrl: z.string().url().describe("项目主落地页 URL"),
      projectSummary: z.string().max(15000).optional().describe("项目简介/产品说明"),
      senderEmail: z.string().email().or(z.literal("")).optional().describe("发件/联系邮箱"),
      imageUrl: z.string().url().or(z.literal("")).optional().describe("项目代表图或 OG 图 URL"),
      assets: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("项目扩展资料 JSON（如标语、分类、关键词、定价、社媒链接、卖点等）"),
    },
    async (input) => {
      try {
        const data = await apiRequest("POST", "/api/publish/projects", {
          body: input,
        });
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "update_project",
    "更新已有项目的资料。默认对 assets 做浅合并（mergeAssets=true），避免误覆盖已上传的 Logo/截图等素材。",
    {
      projectId: z.string().min(1).describe("项目 ID"),
      name: z.string().trim().min(1).max(120).optional().describe("项目名称"),
      landingPageUrl: z.string().url().optional().describe("项目落地页 URL"),
      projectSummary: z.string().max(15000).nullable().optional().describe("项目简介"),
      senderEmail: z.string().email().or(z.literal("")).nullable().optional().describe("发件/联系邮箱"),
      imageUrl: z.string().url().or(z.literal("")).nullable().optional().describe("封面图/OG 图 URL"),
      assets: z.record(z.string(), z.unknown()).optional().describe("要更新的扩展资料字段"),
      mergeAssets: z.boolean().default(true).describe("是否将 assets 与现有资料合并（默认 true）"),
    },
    async ({ projectId, mergeAssets, assets, ...rest }) => {
      try {
        let nextAssets = assets;
        if (assets && mergeAssets) {
          const current = await findProject(projectId);
          nextAssets = { ...(current.assets ?? {}), ...assets };
        }
        const payload: Record<string, unknown> = { ...rest };
        if (nextAssets !== undefined) payload.assets = nextAssets;
        const data = await apiRequest("PATCH", `/api/publish/projects/${encodeURIComponent(projectId)}`, {
          body: payload,
        });
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "upload_project_media",
    "为项目上传本地图片作为 Logo 或产品截图，或自动抓取项目官网的 Logo 与截图并绑定到项目。",
    {
      mode: z
        .enum(["upload", "capture"])
        .default("upload")
        .describe("upload: 上传本地图片或 dataUrl；capture: 自动抓取官网 Logo 与截图"),
      projectId: z.string().min(1).optional().describe("目标项目 ID；提供后会自动绑定到该项目的素材库"),
      kind: z.enum(["logo", "screenshot"]).optional().describe("upload 模式下必填：logo 或 screenshot"),
      filePath: z.string().optional().describe("upload 模式：本地图片路径（支持 PNG/JPG/WebP/GIF/SVG）"),
      dataUrl: z.string().optional().describe("upload 模式：直接传 data:image/...;base64,... 字符串"),
      label: z.string().max(120).optional().describe("图片标签说明"),
      url: z.string().url().optional().describe("capture 模式：要抓取的网页 URL（省略时若提供 projectId 则自动用项目落地页）"),
      captureLogo: z.boolean().default(true).describe("capture 模式：是否抓取 Logo"),
      captureScreenshot: z.boolean().default(true).describe("capture 模式：是否抓取页面截图"),
      preferOgImage: z.boolean().default(true).describe("capture 模式：是否优先使用 OG 图"),
    },
    async (input) => {
      try {
        if (input.mode === "capture") {
          let targetUrl = input.url;
          if (!targetUrl && input.projectId) {
            const project = await findProject(input.projectId);
            targetUrl = project.landingPageUrl;
          }
          if (!targetUrl) {
            throw new Error("capture 模式必须提供 url 或有效的 projectId");
          }
          const captured = await apiRequest("POST", "/api/publish/projects/capture-media", {
            body: {
              url: targetUrl,
              projectId: input.projectId,
              captureLogo: input.captureLogo,
              captureScreenshot: input.captureScreenshot,
              preferOgImage: input.preferOgImage,
              persist: Boolean(input.projectId),
            },
            timeoutMs: 120_000,
          });
          return okResult(captured);
        }

        if (!input.kind) {
          throw new Error("upload 模式必须指定 kind（logo 或 screenshot）");
        }
        const resolvedDataUrl = input.dataUrl?.trim()
          ? input.dataUrl.trim()
          : input.filePath
            ? readLocalImageAsDataUrl(input.filePath)
            : null;
        if (!resolvedDataUrl) {
          throw new Error("upload 模式必须提供 filePath 或 dataUrl");
        }

        const uploaded = await apiRequest<MediaItem>("POST", "/api/publish/projects/upload-media", {
          body: {
            dataUrl: resolvedDataUrl,
            kind: input.kind,
            label: input.label,
          },
          timeoutMs: 60_000,
        });

        if (!input.projectId) {
          return okResult({ uploaded, boundToProject: false });
        }

        const project = await findProject(input.projectId);
        const existingAssets = (project.assets ?? {}) as Record<string, unknown>;
        const existingMedia = (existingAssets.media ?? {}) as { logo?: MediaItem | null; screenshots?: MediaItem[] };
        const nextMedia =
          input.kind === "logo"
            ? { ...existingMedia, logo: uploaded }
            : {
                ...existingMedia,
                screenshots: [uploaded, ...(existingMedia.screenshots ?? [])].slice(0, 6),
              };

        const updatedProject = await apiRequest("PATCH", `/api/publish/projects/${encodeURIComponent(input.projectId)}`, {
          body: {
            assets: {
              ...existingAssets,
              media: nextMedia,
            },
          },
        });
        return okResult({ uploaded, boundToProject: true, project: updatedProject });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "get_project_backlink_profile",
    "查询指定项目的全维度外链结构画像：返回已发外链按四大策略分类（目录/社区/资料页及其他/评论）与具体外链类型的实际占比 vs 目标配比缺口、dofollow/nofollow 占比、站点权重 AS 分布、目标落地页（首页 vs 内页）与锚文本分布、库中各分类剩余未发库存及调整建议；可选一并返回已发外链明细。",
    {
      projectId: z.string().min(1).describe("项目 ID"),
      includeLinks: z.boolean().default(false).describe("是否一并返回已发布外链明细列表（默认 false）"),
      linksLimit: z.number().int().min(1).max(200).default(50).describe("当 includeLinks=true 时最多返回的外链明细条数（1-200）"),
    },
    async ({ projectId, includeLinks, linksLimit }) => {
      try {
        const encoded = encodeURIComponent(projectId);
        const data = await apiRequest("GET", `/api/publish/projects/${encoded}/backlink-profile`, {
          query: {
            includeLinks: includeLinks ? "1" : "0",
            linksLimit,
          },
        });
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "update_project_publish_strategy",
    "动态调整指定项目的持续发链策略（四大分类配比 publishMix、每日发链上限、最大尝试次数、自动每日滴灌开关与夜间发布时段）。自动浅合并进项目 assets，不会覆盖已有简介/Logo/截图。",
    {
      projectId: z.string().min(1).describe("项目 ID"),
      autoDailyPublish: z.boolean().optional().describe("是否开启每日自动发链"),
      dailyPublishLimit: z.number().int().min(1).max(200).optional().describe("每日目标成功发链上限"),
      dailyMaxAttempts: z.number().int().min(1).max(1000).optional().describe("每日最大总尝试次数（含失败与跳过）"),
      autoPublishSpread: z.boolean().optional().describe("是否开启分散滴灌（而非集中连发）"),
      autoPublishStartHour: z.number().int().min(0).max(23).optional().describe("每日自动发布窗口开始小时（0-23，北京时间）"),
      autoPublishEndHour: z.number().int().min(0).max(23).optional().describe("每日自动发布窗口结束小时（0-23，北京时间）"),
      publishMix: z
        .object({
          directory: z.number().int().min(0).max(100).describe("目录/产品发布站占比（0-100）"),
          community: z.number().int().min(0).max(100).describe("社区/论坛/专栏占比（0-100）"),
          other: z.number().int().min(0).max(100).describe("资料页及其他非评论站占比（0-100）"),
          comment: z.number().int().min(0).max(100).describe("博客评论/留言板占比（0-100，设为 0 则仅作兜底）"),
        })
        .refine((m) => m.directory + m.community + m.other + m.comment === 100, "publishMix 四项占比之和必须等于 100")
        .optional()
        .describe("四大外链分类的目标配比百分比，四项之和必须为 100"),
    },
    async (input) => {
      try {
        const project = await findProject(input.projectId);
        const existingAssets = (project.assets ?? {}) as Record<string, unknown>;
        const nextAssets: Record<string, unknown> = { ...existingAssets };
        if (input.autoDailyPublish !== undefined) nextAssets.autoDailyPublish = input.autoDailyPublish;
        if (input.dailyPublishLimit !== undefined) nextAssets.dailyPublishLimit = input.dailyPublishLimit;
        if (input.dailyMaxAttempts !== undefined) nextAssets.dailyMaxAttempts = input.dailyMaxAttempts;
        if (input.autoPublishSpread !== undefined) nextAssets.autoPublishSpread = input.autoPublishSpread;
        if (input.autoPublishStartHour !== undefined) nextAssets.autoPublishStartHour = input.autoPublishStartHour;
        if (input.autoPublishEndHour !== undefined) nextAssets.autoPublishEndHour = input.autoPublishEndHour;
        if (input.publishMix !== undefined) nextAssets.publishMix = input.publishMix;

        const encoded = encodeURIComponent(input.projectId);
        await apiRequest("PATCH", `/api/publish/projects/${encoded}`, {
          body: { assets: nextAssets },
        });
        const profile = await apiRequest("GET", `/api/publish/projects/${encoded}/backlink-profile`, {
          query: { includeLinks: "0" },
        });
        return okResult(profile);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
