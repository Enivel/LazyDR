import "./config/env.js";
import { createServer } from "node:http";
import { verifyLocalAgentRequest } from "./config/local-request.js";

for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE" || err.code === "ECONNRESET") return;
    throw err;
  });
}

// 兜底吸收已断开 Socket / 子进程管道延迟抛出的瞬态异常（含 Node 24 undici setTypeOfService EINVAL），防止击穿常驻内存库进程
process.on("uncaughtException", (err: NodeJS.ErrnoException) => {
  if (
    err &&
    (err.code === "EPIPE" ||
      err.code === "ECONNRESET" ||
      err.code === "ERR_STREAM_DESTROYED" ||
      (err.code === "EINVAL" && err.syscall === "setTypeOfService"))
  ) {
    console.warn(`[seo-agent] 忽略已断开管道/瞬态网络异常：${err.code} (${err.syscall ?? "stream"})`);
    return;
  }
  console.error("[seo-agent] 未捕获致命异常：", err);
  process.exit(1);
});
import { campaignInputSchema, type BacklinkWorkflowOutput } from "./schemas.js";
import { DatabaseLockedError, getSeoDatabase, registerBeforeExitHook } from "./db/seo-database.js";
import { cloudSync } from "./linkbuilder/cloud-sync.js";
import { linkRunner } from "./linkbuilder/runner.js";
import { handleLinkbuilderRequest } from "./linkbuilder/routes.js";
import { siteMetricsEnricher } from "./linkbuilder/site-metrics.js";
import { siteMiner } from "./linkbuilder/site-miner.js";
import { projectBacklinkMonitor } from "./linkbuilder/project-backlink-monitor.js";
import {
  analyzePluginPage,
  generatePluginFocusedFieldFill,
  generatePluginFormFill,
} from "./plugin/plugin-workflow.js";

type RunRecord = {
  runId: string;
  createdAt: string;
  input: unknown;
  result: BacklinkWorkflowOutput;
};

const runs: RunRecord[] = [];

function getPagination(url: URL, fallbackPageSize: number) {
  const pageSize = clampPositiveInt(
    Number(url.searchParams.get("pageSize") ?? url.searchParams.get("limit") ?? fallbackPageSize),
    fallbackPageSize,
    200,
  );
  const page = clampPositiveInt(Number(url.searchParams.get("page") ?? 1), 1, 1_000_000);
  return {
    page,
    pageSize,
    limit: pageSize,
    offset: (page - 1) * pageSize,
  };
}

function clampPositiveInt(value: number, fallback: number, max: number) {
  if (!Number.isFinite(value) || value < 1) {
    return fallback;
  }
  return Math.min(max, Math.floor(value));
}

function paginationMeta(page: number, pageSize: number, total: number) {
  return {
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
}

function getFilterValues(url: URL, key: string) {
  return url.searchParams.getAll(key).filter(Boolean);
}

function cleanModelText(value: unknown, fallback: string, maxLength = 80) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return (text || fallback).slice(0, maxLength);
}

function toNullableBoolean(value: unknown) {
  if (typeof value === "boolean") return value;
  if (value === null) return null;
  if (typeof value === "string") {
    if (value.toLowerCase() === "true") return true;
    if (value.toLowerCase() === "false") return false;
  }
  return null;
}

function clampConfidence(value: unknown) {
  const numberValue = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numberValue)) return 0.5;
  return Math.min(1, Math.max(0, numberValue));
}

async function readJson(request: import("node:http").IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function writeJson(
  response: import("node:http").ServerResponse,
  statusCode: number,
  payload: unknown,
) {
  if (response.writableEnded || response.destroyed) return;
  if (!response.headersSent) {
    response.writeHead(statusCode, {
      "Content-Type": "application/json",
      "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
  }
  try {
    response.end(JSON.stringify(payload));
  } catch {
    /* ignore broken client socket */
  }
}

const server = createServer(async (request, response) => {
  request.on("error", () => {});
  response.on("error", () => {});
  try {
    const rejected = verifyLocalAgentRequest(request);
    if (rejected) {
      writeJson(response, rejected.status, { error: rejected.error });
      return;
    }
    if (request.headers.origin) {
      response.setHeader("Access-Control-Allow-Origin", request.headers.origin);
      response.setHeader("Vary", "Origin");
    }
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    if (await handleLinkbuilderRequest(request, response, url)) return;
    if (request.method === "OPTIONS") {
      writeJson(response, 204, {});
      return;
    }

    if (request.method === "GET" && url.pathname === "/health") {
      writeJson(response, 200, {
        ok: true,
        service: "seo-agent",
        mode: "local",
        localInstance: process.env.LAZYDR_LOCAL_INSTANCE ?? null,
        webPort: Number(process.env.SEO_LOCAL_WEB_PORT ?? 3100),
        workflows: ["backlink-outreach"],
      });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/backlink-runs") {
      writeJson(response, 200, { runs });
      return;
    }

    if (url.pathname === "/api/plugin/projects") {
      const db = await getSeoDatabase();
      if (request.method === "GET") {
        writeJson(response, 200, { projects: db.listPluginProjects() });
        return;
      }

      if (request.method === "POST") {
        const body = await readJson(request);
        const project = db.createPluginProject({
          name: String(body.name ?? ""),
          projectSummary: typeof body.projectSummary === "string" ? body.projectSummary : null,
          landingPageUrl: String(body.landingPageUrl ?? ""),
          senderEmail: typeof body.senderEmail === "string" ? body.senderEmail : null,
          imageUrl: typeof body.imageUrl === "string" ? body.imageUrl : null,
          assets: body.assets,
        });
        writeJson(response, 201, { project, projects: db.listPluginProjects() });
        return;
      }
    }

    const pluginProjectMatch = url.pathname.match(/^\/api\/plugin\/projects\/([^/]+)$/);
    if (pluginProjectMatch) {
      const db = await getSeoDatabase();
      const projectId = decodeURIComponent(pluginProjectMatch[1]);
      if (request.method === "POST") {
        const body = await readJson(request);
        const project = db.updatePluginProject(projectId, {
          name: typeof body.name === "string" ? body.name : undefined,
          projectSummary: typeof body.projectSummary === "string" ? body.projectSummary : undefined,
          landingPageUrl: typeof body.landingPageUrl === "string" ? body.landingPageUrl : undefined,
          senderEmail: typeof body.senderEmail === "string" ? body.senderEmail : undefined,
          imageUrl: typeof body.imageUrl === "string" ? body.imageUrl : undefined,
          assets: Object.prototype.hasOwnProperty.call(body, "assets") ? body.assets : undefined,
        });
        writeJson(response, 200, { project, projects: db.listPluginProjects() });
        return;
      }

      if (request.method === "DELETE") {
        const result = db.deletePluginProject(projectId);
        writeJson(response, 200, { ...result, projects: db.listPluginProjects() });
        return;
      }
    }

    const pluginClaimMatch = url.pathname.match(/^\/api\/plugin\/projects\/([^/]+)\/claim$/);
    if (request.method === "POST" && pluginClaimMatch) {
      const db = await getSeoDatabase();
      const projectId = decodeURIComponent(pluginClaimMatch[1]);
      writeJson(response, 200, { target: db.claimPluginBacklink(projectId) });
      return;
    }

    const pluginTargetsMatch = url.pathname.match(/^\/api\/plugin\/projects\/([^/]+)\/targets$/);
    if (request.method === "GET" && pluginTargetsMatch) {
      const db = await getSeoDatabase();
      const projectId = decodeURIComponent(pluginTargetsMatch[1]);
      const targets = db.listPluginTargets(projectId);
      writeJson(response, 200, {
        targets,
        submittedTargets: targets.filter((target) => String(target.status ?? "") === "sent"),
      });
      return;
    }

    const pluginAvailableMatch = url.pathname.match(/^\/api\/plugin\/projects\/([^/]+)\/available-targets$/);
    if (request.method === "GET" && pluginAvailableMatch) {
      const db = await getSeoDatabase();
      const projectId = decodeURIComponent(pluginAvailableMatch[1]);
      const limit = Number(url.searchParams.get("limit") || 120);
      writeJson(response, 200, { availableTargets: db.listPluginAvailableBacklinks(projectId, limit) });
      return;
    }

    const pluginSelectTargetMatch = url.pathname.match(/^\/api\/plugin\/projects\/([^/]+)\/select-target$/);
    if (request.method === "POST" && pluginSelectTargetMatch) {
      const db = await getSeoDatabase();
      const projectId = decodeURIComponent(pluginSelectTargetMatch[1]);
      const body = await readJson(request);
      writeJson(response, 200, { target: db.selectPluginBacklink(projectId, String(body.sourceHost ?? "")) });
      return;
    }

    const pluginTargetStatusMatch = url.pathname.match(/^\/api\/plugin\/projects\/([^/]+)\/target-status$/);
    if (request.method === "POST" && pluginTargetStatusMatch) {
      const db = await getSeoDatabase();
      const projectId = decodeURIComponent(pluginTargetStatusMatch[1]);
      const body = await readJson(request);
      const sourceHost = String(body.sourceHost ?? "");
      const status = String(body.status ?? "");
      if (status === "sent" && body.markReusable === true) {
        writeJson(response, 200, db.markPluginTargetSubmittedAndUsable(
          projectId,
          sourceHost,
          typeof body.reason === "string" ? body.reason : null,
        ));
        return;
      }
      if (status === "excluded") {
        writeJson(response, 200, {
          target: db.excludePluginBacklink(projectId, sourceHost, typeof body.reason === "string" ? body.reason : null),
        });
        return;
      }
      if (!["skipped", "sent", "manual_required", "failed", "claimed"].includes(status)) {
        writeJson(response, 400, { error: "Unsupported target status" });
        return;
      }
      writeJson(response, 200, {
        target: db.updatePluginTargetStatus(projectId, sourceHost, {
          status: status as "skipped" | "sent" | "manual_required" | "failed" | "claimed",
          statusReason: typeof body.reason === "string" ? body.reason : null,
          raw: body.raw,
          submittedAt: status === "sent" ? new Date().toISOString() : null,
        }),
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/plugin/analyze-page") {
      const db = await getSeoDatabase();
      const body = await readJson(request);
      const sourceHost = String(body.sourceHost ?? "");
      const page = body.page ?? {};
      const analysis = await analyzePluginPage({ sourceHost, page });
      const profile = db.upsertPluginSiteProfile({
        sourceHost,
        categoryName: cleanModelText(analysis.categoryName, "其他"),
        subcategoryName: cleanModelText(analysis.subcategoryName, "无法判断"),
        submissionType: cleanModelText(analysis.submissionType, "无法判断"),
        paidRequired: toNullableBoolean(analysis.paidRequired),
        loginRequired: toNullableBoolean(analysis.loginRequired),
        reciprocalRequired: toNullableBoolean(analysis.reciprocalRequired),
        autoSubmitPossible: toNullableBoolean(analysis.autoSubmitPossible),
        confidence: clampConfidence(analysis.confidence),
        summary: cleanModelText(analysis.summary, "已完成插件分析。", 240),
        analyzedUrl: typeof page.url === "string" ? page.url : "",
        raw: analysis,
      });
      writeJson(response, 200, { analysis, profile, tags: db.listTags(), linkTypes: db.listLinkTypeTags() });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/plugin/fill-form") {
      const db = await getSeoDatabase();
      const body = await readJson(request);
      const project = db.getOutreachTask(String(body.projectId ?? ""));
      if (!project) {
        writeJson(response, 404, { error: "项目不存在" });
        return;
      }
      const sourceHost = String(body.sourceHost ?? "");
      const page = body.page ?? {};
      const analysis = await analyzePluginPage({ sourceHost, page });
      const profile = db.upsertPluginSiteProfile({
        sourceHost,
        categoryName: cleanModelText(analysis.categoryName, "其他"),
        subcategoryName: cleanModelText(analysis.subcategoryName, "无法判断"),
        submissionType: cleanModelText(analysis.submissionType, "无法判断"),
        paidRequired: toNullableBoolean(analysis.paidRequired),
        loginRequired: toNullableBoolean(analysis.loginRequired),
        reciprocalRequired: toNullableBoolean(analysis.reciprocalRequired),
        autoSubmitPossible: toNullableBoolean(analysis.autoSubmitPossible),
        confidence: clampConfidence(analysis.confidence),
        summary: cleanModelText(analysis.summary, "已完成插件分析。", 240),
        analyzedUrl: typeof page.url === "string" ? page.url : "",
        raw: analysis,
      });
      const fill = await generatePluginFormFill({
        project,
        profile,
        page,
        imageAssets: Array.isArray(body.imageAssets) ? body.imageAssets : [],
      });
      const { modelMessage, ...publicFill } = fill;
      writeJson(response, 200, { fill: publicFill, analysis, profile, modelMessage });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/plugin/fill-focused-field") {
      const db = await getSeoDatabase();
      const body = await readJson(request);
      const project = db.getOutreachTask(String(body.projectId ?? ""));
      if (!project) {
        writeJson(response, 404, { error: "项目不存在" });
        return;
      }
      const sourceHost = String(body.sourceHost ?? "");
      const page = body.page ?? {};
      const previousModelMessage = typeof body.previousModelMessage === "string" ? body.previousModelMessage : "";
      let profile = db.getPluginSiteProfile(sourceHost) ?? undefined;
      let analysis: Awaited<ReturnType<typeof analyzePluginPage>> | null = null;
      if (!previousModelMessage) {
        analysis = await analyzePluginPage({ sourceHost, page });
        profile = db.upsertPluginSiteProfile({
          sourceHost,
          categoryName: cleanModelText(analysis.categoryName, "其他"),
          subcategoryName: cleanModelText(analysis.subcategoryName, "无法判断"),
          submissionType: cleanModelText(analysis.submissionType, "无法判断"),
          paidRequired: toNullableBoolean(analysis.paidRequired),
          loginRequired: toNullableBoolean(analysis.loginRequired),
          reciprocalRequired: toNullableBoolean(analysis.reciprocalRequired),
          autoSubmitPossible: toNullableBoolean(analysis.autoSubmitPossible),
          confidence: clampConfidence(analysis.confidence),
          summary: cleanModelText(analysis.summary, "已完成插件分析。", 240),
          analyzedUrl: typeof page.url === "string" ? page.url : "",
          raw: analysis,
        });
      }
      const fill = await generatePluginFocusedFieldFill({
        project,
        profile,
        page,
        field: body.field ?? {},
        previousModelMessage,
      });
      const { modelMessage, ...publicFill } = fill;
      writeJson(response, 200, { fill: publicFill, profile, analysis, modelMessage });
      return;
    }

    if (url.pathname === "/api/outreach-tasks") {
      const db = await getSeoDatabase();
      if (request.method === "GET") {
        writeJson(response, 200, { tasks: db.listOutreachTasks() });
        return;
      }

      if (request.method === "POST") {
        const body = await readJson(request);
        const task = db.createOutreachTask({
          name: String(body.name ?? ""),
          projectSummary: typeof body.projectSummary === "string" ? body.projectSummary : null,
          landingPageUrl: String(body.landingPageUrl ?? ""),
          senderEmail: typeof body.senderEmail === "string" ? body.senderEmail : null,
        });
        writeJson(response, 201, { task, tasks: db.listOutreachTasks() });
        return;
      }
    }

    const outreachTaskAvailableMatch = url.pathname.match(/^\/api\/outreach-tasks\/([^/]+)\/available-backlinks$/);
    if (request.method === "GET" && outreachTaskAvailableMatch) {
      const db = await getSeoDatabase();
      const taskId = decodeURIComponent(outreachTaskAvailableMatch[1]);
      writeJson(response, 200, {
        backlinks: db.listAvailableOutreachBacklinks(taskId, {
          category: getFilterValues(url, "category"),
          subcategory: getFilterValues(url, "subcategory"),
          linkType: getFilterValues(url, "linkType"),
          paid: getFilterValues(url, "paid"),
          login: getFilterValues(url, "login"),
          analyzed: getFilterValues(url, "analyzed"),
        }),
        tags: db.listTags(),
        linkTypes: db.listLinkTypeTags(),
      });
      return;
    }

    const outreachTaskTargetsMatch = url.pathname.match(/^\/api\/outreach-tasks\/([^/]+)\/targets$/);
    if (outreachTaskTargetsMatch) {
      const db = await getSeoDatabase();
      const taskId = decodeURIComponent(outreachTaskTargetsMatch[1]);
      if (request.method === "GET") {
        writeJson(response, 200, {
          targets: db.listOutreachTaskTargets(taskId),
        });
        return;
      }

      if (request.method === "POST") {
        const body = await readJson(request);
        const sourceHosts = Array.isArray(body.sourceHosts)
          ? body.sourceHosts.map((item: unknown) => String(item))
          : [];
        const result = db.addOutreachTaskTargets(taskId, sourceHosts);
        writeJson(response, 201, {
          ...result,
          task: db.getOutreachTask(taskId),
          targets: db.listOutreachTaskTargets(taskId),
          backlinks: db.listAvailableOutreachBacklinks(taskId),
        });
        return;
      }
    }

    const outreachTargetResetMatch = url.pathname.match(/^\/api\/outreach-tasks\/([^/]+)\/targets\/([^/]+)\/reset$/);
    if (request.method === "POST" && outreachTargetResetMatch) {
      const db = await getSeoDatabase();
      const taskId = decodeURIComponent(outreachTargetResetMatch[1]);
      const targetId = Number(decodeURIComponent(outreachTargetResetMatch[2]));
      const result = db.resetOutreachTaskTarget(taskId, targetId);
      writeJson(response, 200, {
        ...result,
        task: db.getOutreachTask(taskId),
        targets: db.listOutreachTaskTargets(taskId),
        backlinks: db.listAvailableOutreachBacklinks(taskId),
      });
      return;
    }

    const outreachTaskMatch = url.pathname.match(/^\/api\/outreach-tasks\/([^/]+)$/);
    if (request.method === "GET" && outreachTaskMatch) {
      const db = await getSeoDatabase();
      const taskId = decodeURIComponent(outreachTaskMatch[1]);
      writeJson(response, 200, {
        task: db.getOutreachTask(taskId),
        targets: db.listOutreachTaskTargets(taskId),
        backlinks: db.listAvailableOutreachBacklinks(taskId),
        tags: db.listTags(),
        linkTypes: db.listLinkTypeTags(),
      });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/plugin/backlinks-sync") {
      const pagination = getPagination(url, 200);
      const db = await getSeoDatabase();
      const total = db.countPluginBacklinkSyncRecords();
      writeJson(response, 200, {
        records: db.listPluginBacklinkSyncRecords(pagination),
        blacklist: db.listBlacklistedDomains(),
        pagination: paginationMeta(pagination.page, pagination.pageSize, total),
      });
      return;
    }

    if (url.pathname === "/api/backlink-blacklist") {
      const db = await getSeoDatabase();
      if (request.method === "GET") {
        writeJson(response, 200, { blacklist: db.listBlacklistedDomains() });
        return;
      }

      const body = await readJson(request);
      if (request.method === "POST") {
        const result = db.addBlacklistedDomain({ domain: String(body.domain ?? "") });
        if (result.domain) cloudSync.pushBlacklist(result.domain);
        writeJson(response, 201, { ...result, blacklist: db.listBlacklistedDomains() });
        return;
      }

      if (request.method === "DELETE") {
        const result = db.removeBlacklistedDomain({ domain: String(body.domain ?? "") });
        if (result.domain) cloudSync.deleteBlacklist(result.domain);
        writeJson(response, 200, { ...result, blacklist: db.listBlacklistedDomains() });
        return;
      }
    }

    if (request.method === "POST" && url.pathname === "/api/backlink-runs") {
      const body = await readJson(request);
      const inputData = campaignInputSchema.parse(body);
      // The console and local data APIs don't need a configured AI provider.
      // Initialize this AI workflow only when an explicit request uses it.
      const { mastra } = await import("./mastra/index.js");
      const workflow = mastra.getWorkflow("backlinkOutreachWorkflow");
      const run = await workflow.createRun();
      const workflowResult = await run.start({ inputData });
      if (workflowResult.status !== "success") {
        throw new Error(`Workflow finished with status ${workflowResult.status}`);
      }
      const record: RunRecord = {
        runId: run.runId,
        createdAt: new Date().toISOString(),
        input: inputData,
        result: workflowResult.result as BacklinkWorkflowOutput,
      };
      runs.unshift(record);
      writeJson(response, 201, record);
      return;
    }

    writeJson(response, 404, { error: "Not found" });
  } catch (error) {
    writeJson(response, 500, {
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

const port = Number(process.env.SEO_LOCAL_AGENT_PORT ?? process.env.SEO_AGENT_PORT ?? 4111);

server.on("connection", (socket) => {
  socket.on("error", () => {});
});
server.on("clientError", (_err, socket) => {
  socket.on("error", () => {});
  if (socket.writable && !socket.destroyed) {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`SEO agent API listening on http://localhost:${port}`);
  // Opening the database takes the single-writer lock; exit with a distinct code so a supervisor does not keep retrying.
  getSeoDatabase().then((db) => {
    registerBeforeExitHook(() => linkRunner.shutdown());
    linkRunner.start();
    siteMetricsEnricher.startScheduler(db.links);
    siteMiner.startScheduler(db.links);
    projectBacklinkMonitor.startScheduler(db.links);
  }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(error instanceof DatabaseLockedError ? 78 : 1);
  });
});
