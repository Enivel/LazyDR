import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { apiRequest, errorResult, okResult } from "../client.js";

const siteFilterInputSchema = z.object({
  search: z.string().optional().describe("按域名或标题关键字搜索"),
  statuses: z.array(z.string()).optional().describe("站点状态筛选：workable（可发送）、unexplored（未探索）、blocked（无法发送）、unsupported（不支持）"),
  linkTypes: z.array(z.string()).optional().describe("外链类型筛选（可先调 get_meta_and_tags 查看可选值）"),
  blockCodes: z.array(z.string()).optional().describe("阻塞原因码筛选"),
  guidance: z.array(z.string()).optional().describe("人工指导状态筛选"),
  notPostedFor: z.string().optional().describe("过滤尚未为该项目发布过的站点（填项目 ID）"),
  tags: z.array(z.number().int().positive()).optional().describe("标签 ID 列表（同维度 OR，跨维度 AND）"),
  tagged: z.string().optional().describe("标签覆盖筛选"),
});

export function registerTaskTools(server: McpServer) {
  server.tool(
    "create_batch",
    "创建外链发布（publish）或站点探索（explore）任务批次。可通过 hosts 指定具体域名，或通过 filter + limit 自动选站；publish 时还可通过 targetUrl / anchorTexts / goalNote 指定本批次的建设目标（例如重点推广哪个内页与锚文本），无需为内页单独建项目。",
    {
      name: z.string().max(160).optional().describe("批次名称（留空则自动生成）"),
      kind: z.enum(["publish", "explore"]).describe("任务类型：publish 发布外链，explore 探索站点"),
      projectIds: z.array(z.string().min(1)).max(100).default([]).describe("目标项目 ID 列表（publish 时通常传 1 个或多个项目 ID）"),
      expectedLandingPageUrl: z.string().url().optional().describe("单项目发布时核对已知的项目官网，不一致则拒绝创建"),
      hosts: z.array(z.string().min(1)).max(20000).optional().describe("显式指定目标站点域名列表"),
      filter: siteFilterInputSchema.optional().describe("未指定 hosts 时用于自动选站的筛选条件"),
      limit: z.number().int().min(1).max(20000).optional().describe("使用 filter 自动选站时的最大站点数"),
      includeBlocked: z.boolean().default(false).describe("是否包含已标为无法发送/不支持的站点"),
      skipHuman: z.boolean().default(false).describe("是否开启无人值守模式（遇人工步骤直接跳过而不挂起）"),
      runWhilePaused: z.boolean().optional().describe("是否在手动暂停时单独运行该批次。只排队请明确传 false，少量指定站点默认可能直接执行"),
      autoReplenish: z.boolean().optional().describe("按筛选条件创建发布任务时，遇明确失败是否按原类目配比自动补站（默认 true）"),
      targetUrl: z.string().url().optional().describe("可选：本次重点推广的内页/专题页 URL（留空默认推广项目主落地页，用于直接给内页做外链而无需新建项目）"),
      anchorTexts: z.array(z.string().trim().min(1).max(120)).max(12).optional().describe("可选：本次批次优先使用的锚文本列表（留空沿用项目默认锚文本）"),
      goalNote: z.string().max(1000).optional().describe("可选：本次外链建设目标与推广角度说明（如推广哪个功能卖点、目标受众、话术风格等）"),
    },
    async (input) => {
      try {
        if (!input.hosts?.length && !input.filter) {
          throw new Error("请至少提供 hosts 或 filter 来指定目标站点");
        }
        const campaignGoal =
          input.targetUrl || input.anchorTexts?.length || input.goalNote
            ? {
                ...(input.targetUrl ? { targetUrl: input.targetUrl } : {}),
                ...(input.anchorTexts?.length ? { anchorTexts: input.anchorTexts } : {}),
                ...(input.goalNote ? { note: input.goalNote } : {}),
              }
            : undefined;
        const data = await apiRequest("POST", "/api/publish/batches", {
          body: {
            name: input.name ?? "",
            kind: input.kind,
            projectIds: input.projectIds,
            expectedLandingPageUrl: input.expectedLandingPageUrl,
            hosts: input.hosts,
            filter: input.filter,
            limit: input.limit,
            includeBlocked: input.includeBlocked,
            skipHuman: input.skipHuman,
            runWhilePaused: input.runWhilePaused,
            ...(input.autoReplenish !== undefined ? { autoReplenish: input.autoReplenish } : {}),
            ...(campaignGoal ? { campaignGoal } : {}),
          },
        });
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "list_batches",
    "查看最近的任务批次，或按批次 ID 查询状态、计数和任务 ID 列表。",
    {
      projectId: z.string().optional().describe("可选，仅查看指定项目的批次"),
      batchId: z.string().min(1).optional().describe("只查单个批次，与 projectId 互斥"),
    },
    async ({ projectId, batchId }) => {
      try {
        if (batchId && projectId) throw new Error("单个批次详情不能同时按项目过滤");
        if (batchId) return okResult(await apiRequest("GET", `/api/publish/batches/${encodeURIComponent(batchId)}`));
        const data = await apiRequest("GET", "/api/publish/batches", {
          query: { projectId },
        });
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "control_batch",
    "暂停、恢复或停止一个任务批次。",
    {
      batchId: z.string().min(1).describe("批次 ID"),
      action: z.enum(["pause", "resume", "stop"]).describe("pause 暂停，resume 恢复，stop 停止并取消运行中任务"),
    },
    async ({ batchId, action }) => {
      try {
        const data = await apiRequest("POST", `/api/publish/batches/${encodeURIComponent(batchId)}/${action}`);
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "list_jobs",
    "分页查询发布/探索/发文任务列表，支持按项目、批次、状态、站点、待处理、已发布等条件筛选。",
    {
      page: z.number().int().min(1).default(1).describe("页码"),
      pageSize: z.number().int().min(1).max(100).default(25).describe("每页条数（1-100）"),
      sort: z.enum(["default", "recent"]).default("recent").describe("排序方式"),
      search: z.string().optional().describe("关键词搜索（域名、原因、链接等）"),
      jobIds: z.array(z.string().trim().min(1).max(128)).min(1).max(200).optional().describe("任务 ID 列表，最多 200 个，结果在 records 中"),
      statuses: z.array(z.string()).optional().describe("状态多选，如 queued/running/submitted/live/failed/needs_human/cancelled"),
      kinds: z.array(z.string()).optional().describe("类型多选，如 publish/explore/article"),
      projectIds: z.array(z.string()).optional().describe("项目 ID 多选"),
      batchId: z.string().optional().describe("批次 ID"),
      sourceHost: z.string().optional().describe("目标站点域名"),
      attention: z.boolean().optional().describe("true 时仅看需要人工关注的异常/待处理任务"),
      posted: z.boolean().optional().describe("true 时仅看已发布/已上线成果"),
      linkRels: z.array(z.string()).optional().describe("链接 rel 属性筛选（如 dofollow/nofollow）"),
      linkTypes: z.array(z.string()).optional().describe("外链类型筛选"),
    },
    async (input) => {
      try {
        const data = await apiRequest("GET", "/api/publish/jobs", {
          query: {
            page: input.page,
            pageSize: input.pageSize,
            sort: input.sort,
            search: input.search,
            jobId: input.jobIds,
            status: input.statuses,
            kind: input.kinds,
            projectId: input.projectIds,
            batchId: input.batchId,
            sourceHost: input.sourceHost,
            attention: input.attention ? "1" : undefined,
            posted: input.posted ? "1" : undefined,
            linkRel: input.linkRels,
            linkType: input.linkTypes,
          },
        });
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "get_job_detail",
    "查询单条任务的完整详情，包括当前阶段、外链结果、模型消耗与执行事件日志。",
    {
      jobId: z.string().min(1).describe("任务 ID"),
      afterEventId: z.number().int().min(0).default(0).describe("仅拉取该事件 ID 之后的增量日志"),
    },
    async ({ jobId, afterEventId }) => {
      try {
        const data = await apiRequest("GET", `/api/publish/jobs/${encodeURIComponent(jobId)}`, {
          query: { after: afterEventId || undefined },
        });
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "manage_job",
    "对单条任务执行运维操作：重试、取消、上线核验、标记已上线/未发布、忽略告警、人工处理后继续或放弃。",
    {
      jobId: z.string().min(1).describe("任务 ID"),
      action: z
        .enum([
          "retry",
          "cancel",
          "verify",
          "mark_live",
          "mark_not_posted",
          "dismiss",
          "human_continue",
          "human_requeue",
          "human_abandon",
        ])
        .describe("操作类型"),
      skipHuman: z.boolean().optional().describe("仅重试时生效，true 表示跳过需要人工的步骤"),
      resultUrl: z.string().url().optional().describe("仅 mark_live 时可选：人工确认的外链上线 URL"),
      since: z.string().min(1).optional().describe("人工接管时传入任务详情的 content.human.since，避免操作到新一轮验证。原页面已失效时需明确选择 human_requeue 重新排队。"),
    },
    async ({ jobId, action, resultUrl, since, skipHuman }) => {
      try {
        const id = encodeURIComponent(jobId);
        let data: unknown;
        switch (action) {
          case "retry":
            data = await apiRequest("POST", `/api/publish/jobs/${id}/retry`, { body: { skipHuman } });
            break;
          case "cancel":
            data = await apiRequest("POST", `/api/publish/jobs/${id}/cancel`);
            break;
          case "verify":
            data = await apiRequest("POST", `/api/publish/jobs/${id}/verify`, { timeoutMs: 120_000 });
            break;
          case "mark_live":
            data = await apiRequest("POST", `/api/publish/jobs/${id}/live`, {
              body: { resultUrl: resultUrl ?? null },
            });
            break;
          case "mark_not_posted":
            data = await apiRequest("POST", `/api/publish/jobs/${id}/not-posted`);
            break;
          case "dismiss":
            data = await apiRequest("POST", `/api/publish/jobs/${id}/dismiss`);
            break;
          case "human_continue":
          case "human_requeue":
          case "human_abandon":
            data = await apiRequest("POST", `/api/publish/jobs/${id}/human`, {
              body: action === "human_requeue" ? { action: "continue", requeue: true }
                : { action: action === "human_abandon" ? "abandon" : "continue", since },
            });
            break;
        }
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "get_runner_status",
    "查看外链执行器与系统健康状态，包括当前运行中的任务、是否暂停（如 Google 未登录或余额不足）、模型配置与待处理数量。",
    {},
    async () => {
      try {
        const data = await apiRequest("GET", "/api/publish/health");
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "control_runner",
    "开启或暂停全局任务调度执行器。",
    {
      enabled: z.boolean().describe("true 启动/恢复调度，false 暂停调度"),
    },
    async ({ enabled }) => {
      try {
        const data = await apiRequest("POST", "/api/publish/runner", {
          body: { enabled },
        });
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
