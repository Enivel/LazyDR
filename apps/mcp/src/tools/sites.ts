import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { apiRequest, errorResult, okResult } from "../client.js";

export function registerSiteAndStatsTools(server: McpServer) {
  server.tool(
    "list_sites",
    "分页筛选反链站点库（支持按状态、外链类型、标签、某项目未发等过滤），便于选站建任务或排查站点状态。",
    {
      page: z.number().int().min(1).default(1).describe("页码"),
      pageSize: z.number().int().min(1).max(100).default(25).describe("每页条数（1-100）"),
      search: z.string().optional().describe("按域名或标题搜索"),
      statuses: z.array(z.string()).optional().describe("站点状态多选：workable（可发送）、unexplored（未探索）、blocked（无法发送）、unsupported（不支持）"),
      linkTypes: z.array(z.string()).optional().describe("外链类型多选"),
      blockCodes: z.array(z.string()).optional().describe("阻塞原因码多选"),
      notPostedFor: z.string().optional().describe("仅返回尚未给该项目发布过的站点（项目 ID）"),
      tags: z.array(z.number().int().positive()).optional().describe("标签 ID 列表（同维度 OR，跨维度 AND）"),
      tagged: z.string().optional().describe("标签状态过滤"),
      sort: z.string().optional().describe("排序字段"),
      order: z.enum(["asc", "desc"]).optional().describe("排序方向"),
    },
    async (input) => {
      try {
        const data = await apiRequest("GET", "/api/publish/sites", {
          query: {
            page: input.page,
            pageSize: input.pageSize,
            search: input.search,
            status: input.statuses,
            linkType: input.linkTypes,
            blockCode: input.blockCodes,
            notPostedFor: input.notPostedFor,
            tag: input.tags,
            tagged: input.tagged,
            sort: input.sort,
            order: input.order,
          },
        });
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "get_site_detail",
    "查看单个反链站点的完整档案，包括属性、当前状态、可回放流程状态和发送笔记。",
    {
      host: z.string().min(1).describe("站点域名（如 example.com）"),
    },
    async ({ host }) => {
      try {
        const data = await apiRequest("GET", `/api/publish/sites/${encodeURIComponent(host)}`);
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "add_site",
    "向反链站点库录入一个新站点 URL，系统会默认将其加入自动识别/预筛队列。",
    {
      url: z.string().url().describe("站点入口 URL"),
      title: z.string().max(200).optional().describe("可选标题备注"),
      skipPrescreen: z.boolean().default(false).describe("是否跳过自动识别队列"),
    },
    async (input) => {
      try {
        const data = await apiRequest("POST", "/api/publish/sites", {
          body: input,
        });
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "import_sites",
    "批量录入本机外链库并在后台预筛。仅传网址数组或 CSV 文本，不读取文件，不发外链。返回本地入库结果，不代表公共库已接收。",
    {
      urls: z.array(z.string()).min(1).max(1000).optional().describe("公开站点入口网址，每批最多 1000 条"),
      csv: z.string().min(1).max(512_000).optional().describe("CSV 文本，多列时用 url 标出网址列。与 urls 二选一"),
    },
    async (input) => {
      try {
        if (Boolean(input.urls) === Boolean(input.csv)) throw new Error("请只传 urls 或 csv 其中一项");
        return okResult(await apiRequest("POST", "/api/publish/sites/import", { body: input }));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "get_meta_and_tags",
    "获取系统字典：所有外链类型、阻塞原因码，以及站点标签维度与标签列表（用于精准构造筛选参数）。",
    {
      dimension: z.string().optional().describe("可选，仅查询某一维度的标签（如 site_type/topic/language/region/audience）"),
    },
    async ({ dimension }) => {
      try {
        const [meta, tags] = await Promise.all([
          apiRequest("GET", "/api/publish/meta"),
          apiRequest("GET", "/api/publish/tags", { query: { dimension } }),
        ]);
        return okResult({ meta, tags });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "get_dashboard_stats",
    "查询全库总览统计数据（站点状态分布、外链发布成果、待处理数、标签覆盖等聚合口径，已排除黑名单）。",
    {},
    async () => {
      try {
        const data = await apiRequest("GET", "/api/publish/stats");
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "get_daily_stats",
    "查询按天聚合的发布趋势数据，可指定最近天数和单个项目。",
    {
      days: z.number().int().min(1).max(365).default(14).describe("统计最近多少天（默认 14）"),
      projectId: z.string().optional().describe("可选，仅统计指定项目"),
    },
    async ({ days, projectId }) => {
      try {
        const data = await apiRequest("GET", "/api/publish/stats/daily", {
          query: { days, projectId },
        });
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "get_usage_stats",
    "查询今日与累计的模型调用次数、Token 与费用统计。",
    {},
    async () => {
      try {
        const data = await apiRequest("GET", "/api/publish/usage");
        return okResult(data);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
