import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { getSeoDatabase } from "../db/seo-database.js";
import { auditUncertainJobs, EVIDENCE_DIR, evidencePath, submittedVerifySweep, verifyJob, type ScreenshotKind } from "./agent.js";
import { readDiagnosticBundle } from "./failure-bundle.js";
import { handleArticleRoute } from "./article-routes.js";
import { browserManager } from "./browser.js";
import { rankSchemes, runClickScheme } from "./click-scheme.js";
import { closeInspector, inspectorFrame, inspectorFrameJpeg, inspectorInfo, inspectorVisualAction, inspectorEval, inspectorCdp, inspectorSnapshot, inspectorPointerClick, inspectorInput, inspectorNavigate, inspectorReplay, inspectorRefresh, isStreamMuted, openInspector, sweepInspectors } from "./inspector.js";
import { cloudSync } from "./cloud-sync.js";
import { captureProjectMedia, isValidMediaFileName, mediaFilePath, mediaMimeType, readProjectMedia, saveUploadedMedia } from "./media.js";
import { callJsonModel, modelInfo } from "./model.js";
import { modelEndpoint, publicModelConfig, readModelConfig, saveModelConfig } from "../config/model-config.js";
import { blockedRecheckQueue, prescreenQueue, prescreenSite } from "./prescreen.js";
import { classifyAndSaveSite, getClassifierBudgetUsd, getClassifierSpendUsd, isClassifierBudgetExhausted, setClassifierBudgetUsd, siteIntelligenceQueue } from "./site-classifier.js";
import { siteMetricsEnricher } from "./site-metrics.js";
import { siteMiner } from "./site-miner.js";
import { dataForSeo } from "./dataforseo.js";
import { DataForSeoError } from "./dataforseo-budget.js";
import { projectBacklinkMonitor } from "./project-backlink-monitor.js";
import { generateProjectProfile } from "./profile.js";
import { HumanSessionConflict, linkRunner } from "./runner.js";
import { allocateMixQuotas } from "./store.js";
import { handleTagRoute } from "./tag-routes.js";
import { ATTENTION_BUCKETS, BLOCK_CODES, BOOST_LINK_STATUSES, JOB_TRACK_MODES, SITE_READINESS, SITE_SORTS, SITE_STATUSES, type AttentionBucket, type BlockCode, type BoostLinkStatus, type CampaignGoal, type JobTrackMode, type SiteFilter, type SiteReadiness, type SiteSort } from "./types.js";
import { Vault } from "./vault.js";

const accountVault = new Vault();

const webUrl = z.string().url().refine((value) => /^https?:/.test(value), "只支持 HTTP(S) 网址");
const projectSchema = z.object({
  name: z.string().trim().min(1).max(120), landingPageUrl: webUrl,
  projectSummary: z.string().max(15000).nullish(), senderEmail: z.union([z.string().email(), z.literal("")]).nullish(),
  imageUrl: z.union([webUrl, z.literal("")]).nullish(), assets: z.record(z.string(), z.unknown()).nullish(),
});
const projectPatchSchema = projectSchema.partial().extend({
  expectedLandingPageUrl: z.string().optional(),
  assetsPatch: z.record(z.string(), z.unknown()).optional(),
});
const filterSchema = z.object({
  search: z.string().optional(), statuses: z.array(z.string()).optional(), readiness: z.enum(SITE_READINESS).optional(), linkTypes: z.array(z.string()).optional(),
  blockCodes: z.array(z.string()).optional(), guidance: z.array(z.string()).optional(), notPostedFor: z.string().optional(),
  tags: z.array(z.number().int().positive()).optional(), tagged: z.string().optional(),
});
const campaignGoalSchema = z.object({
  targetUrl: z.union([webUrl, z.literal("")]).nullish(),
  anchorTexts: z.array(z.string().trim().min(1).max(120)).max(12).nullish(),
  note: z.string().max(1000).nullish(),
});
const batchSchema = z.object({
  expectedLandingPageUrl: z.string().optional(),
  name: z.string().trim().max(160).default(""), kind: z.enum(["explore", "publish"]),
  projectIds: z.array(z.string()).max(100).default([]), hosts: z.array(z.string()).max(20000).optional(),
  filter: filterSchema.optional(), limit: z.number().int().min(1).max(20000).optional(),
  includeBlocked: z.boolean().default(false), skipHuman: z.boolean().default(false),
  autoReplenish: z.boolean().optional(),
  runWhilePaused: z.boolean().optional(),
  campaignGoal: campaignGoalSchema.nullish(),
  targetUrl: z.union([webUrl, z.literal("")]).nullish(),
  anchorTexts: z.array(z.string().trim().min(1).max(120)).max(12).nullish(),
  goalNote: z.string().max(1000).nullish(),
}).refine((input) => input.hosts?.length || input.filter, "请选择站点或使用筛选条件");
const siteSchema = z.object({
  entryUrl: webUrl.optional(), linkType: z.string().max(40).nullish(), status: z.enum(SITE_STATUSES).optional(),
  blockCode: z.enum(Object.keys(BLOCK_CODES) as [string, ...string[]]).nullish(), blockReason: z.string().max(1000).nullish(),
});
const playbookSchema = z.object({ aiNotes: z.string().max(20000).optional(), humanGuidance: z.string().max(20000).optional(), changeNote: z.string().max(300).nullish(), retry: z.boolean().default(false) });

function reply(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}
function frameSignature(buf: Buffer): string {
  const len = buf.length;
  if (len === 0) return "0";
  const step = Math.max(1, Math.floor(len / 12));
  let hash = len >>> 0;
  for (let i = 0; i < len; i += step) {
    hash = ((hash * 31) ^ buf[i]) >>> 0;
  }
  return `${len}:${hash}:${buf[len - 1]}`;
}

async function streamMjpeg(
  request: IncomingMessage,
  response: ServerResponse,
  opts: {
    isAlive?: () => boolean;
    isMuted: () => boolean;
    nextFrame: () => Promise<Buffer>;
    waitDelay?: (ms: number) => Promise<void>;
    lastActivityAt?: () => number;
    targetActiveMs?: number;
    targetIdleMs?: number;
  },
) {
  response.writeHead(200, {
    "Content-Type": "multipart/x-mixed-replace; boundary=frame",
    "Cache-Control": "no-store, no-cache, must-revalidate",
    Connection: "keep-alive",
  });
  let closed = false;
  const markClosed = () => { closed = true; };
  request.on("close", markClosed);
  response.on("close", markClosed);
  response.on("error", markClosed);

  const sleep = opts.waitDelay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const activeMs = opts.targetActiveMs ?? 45;
  const idleMs = opts.targetIdleMs ?? 150;
  let lastSig = "";
  let unchangedStreak = 0;
  let consecutiveErrors = 0;

  while (!closed) {
    if (opts.isAlive && !opts.isAlive()) break;
    if (opts.isMuted()) {
      await sleep(60);
      continue;
    }
    const frameStarted = Date.now();
    try {
      const jpeg = await opts.nextFrame();
      consecutiveErrors = 0;
      if (closed || response.destroyed) break;
      const sig = frameSignature(jpeg);
      if (sig === lastSig) unchangedStreak++;
      else {
        lastSig = sig;
        unchangedStreak = 0;
      }
      response.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
      response.write(jpeg);
      response.write("\r\n");
    } catch {
      consecutiveErrors++;
      if (opts.isAlive && !opts.isAlive()) break;
      if (consecutiveErrors > 25) break;
      await sleep(80);
      continue;
    }
    const recentInput = opts.lastActivityAt ? Date.now() - opts.lastActivityAt() < 2500 : false;
    const targetMs = unchangedStreak >= 6 && !recentInput ? idleMs : activeMs;
    const elapsed = Date.now() - frameStarted;
    const waitMs = Math.max(4, targetMs - elapsed);
    await sleep(waitMs);
  }
  if (!response.destroyed) response.end();
  return true;
}
async function readBody(request: IncomingMessage, maxBytes = 512_000) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > maxBytes) throw new Error("请求内容过大");
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
}
const loopback = (host: string) => ["localhost", "127.0.0.1", "[::1]"].includes(host);
/** Browser automation runs with the user's Google session, so only local same-origin callers are accepted. */
function checkLocal(request: IncomingMessage) {
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress ?? "")) throw new Error("仅允许本机访问");
  if (!loopback(new URL(`http://${request.headers.host ?? "invalid"}`).hostname)) throw new Error("仅允许本机访问");
  const origin = request.headers.origin;
  if (origin && !loopback(new URL(origin).hostname)) throw new Error("拒绝跨站请求");
  if (request.headers["sec-fetch-site"] === "cross-site") throw new Error("拒绝跨站请求");
  if (!["GET", "HEAD", "DELETE"].includes(request.method ?? "GET") && !request.headers["content-type"]?.startsWith("application/json")) throw new Error("写操作必须使用 application/json");
}
const list = (url: URL, key: string) => url.searchParams.getAll(key).filter(Boolean);
function siteFilter(url: URL): SiteFilter {
  const rawReadiness = url.searchParams.get("readiness") ?? "";
  const rawRisky = url.searchParams.get("risky") ?? "";
  return {
    page: Number(url.searchParams.get("page")) || 1, pageSize: Number(url.searchParams.get("pageSize")) || 25,
    search: url.searchParams.get("search") ?? undefined, statuses: list(url, "status"),
    readiness: SITE_READINESS.includes(rawReadiness as SiteReadiness) ? (rawReadiness as SiteReadiness) : undefined,
    linkTypes: list(url, "linkType"),
    blockCodes: list(url, "blockCode"), guidance: list(url, "guidance"), notPostedFor: url.searchParams.get("notPostedFor") ?? undefined,
    tags: list(url, "tag").map(Number).filter((id) => Number.isInteger(id) && id > 0), tagged: url.searchParams.get("tagged") ?? undefined,
    risky: rawRisky === "only" || rawRisky === "exclude" ? rawRisky : undefined,
    sort: SITE_SORTS.includes(url.searchParams.get("sort") as SiteSort) ? (url.searchParams.get("sort") as SiteSort) : undefined,
    order: ["asc", "desc"].includes(url.searchParams.get("order") ?? "") ? (url.searchParams.get("order") as "asc" | "desc") : undefined,
  };
}

let resumedOnce = false;
export async function handleLinkbuilderRequest(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith("/api/publish/")) return false;
  try {
    checkLocal(request);
    const seoDb = await getSeoDatabase();
    const store = seoDb.links;
    if (!resumedOnce) {
      resumedOnce = true;
      setTimeout(() => { try { siteIntelligenceQueue.resumeIfPending(store); } catch { /* ignore */ } }, 1500).unref?.();
    }
    const segments = url.pathname.slice("/api/publish/".length).split("/").map(decodeURIComponent);
    const [resource, id, action, subId] = segments;
    const method = request.method ?? "GET";
    const body = (maxBytes?: number) => readBody(request, maxBytes);
    if (await handleTagRoute(store, { method, path: segments, url, body: () => body(), reply: (status, payload) => reply(response, status, payload) })) return true;
    if (await handleArticleRoute(store, { method, path: segments, url, body: () => body(), reply: (status, payload) => reply(response, status, payload) })) return true;

    if (resource === "media" && id && method === "GET" && !action) {
      if (!isValidMediaFileName(id)) return reply(response, 400, { error: "无效的图片文件名" }), true;
      const file = mediaFilePath(id);
      if (!existsSync(file)) return reply(response, 404, { error: "图片不存在" }), true;
      response.writeHead(200, { "Content-Type": mediaMimeType(id), "Cache-Control": "no-store" });
      response.end(readFileSync(file));
      return true;
    }

    if (method === "GET" && resource === "health") {
      return reply(response, 200, {
        model: await modelInfo(),
        runner: linkRunner.status(),
        storage: seoDb.storageStats(),
        httpTemplates: store.listHttpTemplateStats(),
        prescreen: prescreenQueue.status(),
        cloud: cloudSync.status(),
        attentionCount: store.attentionCount(),
      }), true;
    }

    if (resource === "dataforseo") {
      try {
        if (method === "GET" && !id) {
          return reply(response, 200, {
            ...dataForSeo.status(store, url.searchParams.get("month") ?? undefined),
            monitor: projectBacklinkMonitor.status(store),
          }), true;
        }
        if ((method === "PUT" && !id) || (method === "POST" && id === "test" && !action)) {
          const rawInput = (await body(16 * 1024)) as Record<string, unknown>;
          const { monitor: monitorInput, ...dfsInput } = rawInput && typeof rawInput === "object" ? rawInput : {};
          const wasEnabled = dataForSeo.enabled(store);
          const wasMiner = dataForSeo.enabledForMiner(store);
          const wasMetrics = dataForSeo.enabledForMetrics(store);
          const result = await dataForSeo.configure(store, dfsInput, method === "POST");
          if (method === "PUT") {
            if (monitorInput && typeof monitorInput === "object") {
              const parsedMonitor = z.object({
                autoEnabled: z.boolean().optional(),
                intervalDays: z.number().int().min(1).max(30).optional(),
                projectIds: z.array(z.string().trim().min(1)).optional(),
                maxRowsPerProject: z.number().int().min(10).max(1000).optional(),
              }).strict().parse(monitorInput);
              projectBacklinkMonitor.saveConfig(store, parsedMonitor);
            }
            siteMiner.dataForSeoChanged(wasMiner !== dataForSeo.enabledForMiner(store));
            siteMetricsEnricher.dataForSeoChanged(wasMetrics !== dataForSeo.enabledForMetrics(store));
            projectBacklinkMonitor.dataForSeoChanged(wasEnabled !== result.config.enabled);
          }
          return reply(response, 200, {
            ...result,
            monitor: projectBacklinkMonitor.status(store),
          }), true;
        }
        if (id === "monitor") {
          if (method === "GET" && !action) {
            return reply(response, 200, {
              monitor: projectBacklinkMonitor.status(store),
              dataForSeoEnabled: dataForSeo.enabled(store),
              dailyLimitUsd: dataForSeo.status(store).config.dailyLimitUsd,
              monthlyLimitUsd: dataForSeo.status(store).config.monthlyLimitUsd,
            }), true;
          }
          if ((method === "POST" || method === "PUT") && action === "config") {
            const parsedMonitor = z.object({
              autoEnabled: z.boolean().optional(),
              intervalDays: z.number().int().min(1).max(30).optional(),
              projectIds: z.array(z.string().trim().min(1)).optional(),
              maxRowsPerProject: z.number().int().min(10).max(1000).optional(),
            }).strict().parse(await body(16 * 1024));
            projectBacklinkMonitor.saveConfig(store, parsedMonitor);
            return reply(response, 200, {
              monitor: projectBacklinkMonitor.status(store),
            }), true;
          }
          if (method === "POST" && action === "run") {
            const input = z.object({
              projectIds: z.array(z.string().trim().min(1)).optional(),
              forceDetail: z.boolean().optional(),
            }).parse(await body(16 * 1024));
            const before = projectBacklinkMonitor.status(store);
            if (before.running) {
              return reply(response, 200, { started: false, monitor: before }), true;
            }
            if (!dataForSeo.enabled(store)) {
              throw new DataForSeoError("请先在「设置 → DataForSEO」启用凭据与预算，再同步项目外链。");
            }
            const targetIds = input.projectIds?.length ? input.projectIds : before.config.projectIds;
            const validCount = before.projects.filter((p) => p.targetHost && targetIds.includes(p.id)).length;
            if (validCount === 0) {
              throw new DataForSeoError("请先至少勾选 1 个已填写网站域名的监控项目。");
            }
            void projectBacklinkMonitor.run(store, {
              source: "manual",
              projectIds: input.projectIds,
              forceDetail: input.forceDetail,
            }).catch(() => undefined);
            return reply(response, 200, { started: true, monitor: projectBacklinkMonitor.status(store) }), true;
          }
          if (method === "GET" && action === "backlinks") {
            const rawMatched = url.searchParams.get("matched") ?? "all";
            const matched = rawMatched === "matched" || rawMatched === "organic" ? rawMatched : "all";
            return reply(response, 200, store.listProjectBacklinks({
              projectIds: list(url, "projectId"),
              search: url.searchParams.get("search") ?? undefined,
              linkRels: list(url, "linkRel"),
              matched,
              page: Number(url.searchParams.get("page")) || 1,
              pageSize: Number(url.searchParams.get("pageSize")) || 25,
            })), true;
          }
          if (method === "GET" && action === "history") {
            const pid = url.searchParams.get("projectId") ?? undefined;
            const limit = Number(url.searchParams.get("limit")) || 30;
            return reply(response, 200, { records: store.listProjectMonitorHistory(pid, limit) }), true;
          }
          if (method === "POST" && action === "stop") {
            projectBacklinkMonitor.stop();
            return reply(response, 200, { stopped: true, monitor: projectBacklinkMonitor.status(store) }), true;
          }
        }
        return reply(response, 404, { error: "无效的 DataForSEO 请求" }), true;
      } catch (error) {
        // JSON 解析错误可能含原始输入，不能直接回显。
        const message = error instanceof DataForSeoError ? error.message : "DataForSEO 请求失败，请检查输入与本地存储。";
        return reply(response, 400, { error: message }), true;
      }
    }

    // ---------- 模型 API 配置（界面可改，落库持久化） ----------
    if (resource === "model-config") {
      if (method === "GET" && !id) return reply(response, 200, publicModelConfig(await readModelConfig())), true;
      if (method === "PUT" && !id) {
        const input = z.object({
          provider: z.enum(["openai", "dsh"]).optional(),
          baseUrl: z.string().trim().max(500).optional(),
          apiKey: z.string().max(400).optional(),
          model: z.string().trim().max(160).optional(),
          unrestricted: z.boolean().optional(),
        }).parse(await body(16 * 1024));
        const saved = await saveModelConfig(input);
        return reply(response, 200, publicModelConfig(saved)), true;
      }
      if (method === "POST" && id === "models") {
        const input = z.object({
          baseUrl: z.string().trim().max(500).optional(),
          apiKey: z.string().max(400).optional(),
        }).parse(await body(16 * 1024));
        const config = await readModelConfig();
        const savedBase = config.baseUrl.replace(/\/+$/, "");
        const cleanBase = (input.baseUrl || savedBase).replace(/\/+$/, "");
        if (!/^https?:\/\/[^\s]+$/i.test(cleanBase)) {
          return reply(response, 400, { ok: false, models: [], error: "请先填写有效的接口地址" }), true;
        }
        if (cleanBase !== savedBase && !input.apiKey?.trim()) {
          return reply(response, 400, { ok: false, models: [], error: "更换接口地址时请填写新服务的 API Key" }), true;
        }
        const apiKey = input.apiKey?.trim() || (cleanBase !== savedBase ? "" : config.apiKey);
        const modelsUrl = cleanBase.endsWith("/models")
          ? cleanBase
          : cleanBase.endsWith("/chat/completions")
            ? cleanBase.replace(/\/chat\/completions$/, "/models")
            : /\/v\d+$/i.test(cleanBase)
              ? `${cleanBase}/models`
              : `${cleanBase}/v1/models`;
        try {
          const res = await fetch(modelsUrl, {
            method: "GET",
            redirect: "error",
            headers: {
              ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
              Accept: "application/json",
            },
            signal: AbortSignal.timeout(15_000),
          });
          const text = await res.text().catch(() => "");
          if (!res.ok) {
            return reply(response, 200, {
              ok: false,
              models: [],
              endpoint: modelsUrl,
              error: `拉取模型列表失败（HTTP ${res.status}）${text ? `: ${text.slice(0, 120)}` : ""}`,
            }), true;
          }
          const parsed = JSON.parse(text || "{}") as {
            data?: Array<{ id?: string; name?: string } | string>;
            models?: Array<{ id?: string; name?: string } | string>;
          };
          const rawList = Array.isArray(parsed.data) ? parsed.data : Array.isArray(parsed.models) ? parsed.models : [];
          const models = [...new Set(
            rawList
              .map((item) => (typeof item === "string" ? item : String(item?.id || item?.name || "")).trim())
              .filter(Boolean),
          )].sort();
          return reply(response, 200, { ok: true, models, endpoint: modelsUrl }), true;
        } catch (error) {
          return reply(response, 200, {
            ok: false,
            models: [],
            endpoint: modelsUrl,
            error: error instanceof Error ? error.message : "无法解析该接口的模型列表",
          }), true;
        }
      }
      if (method === "POST" && id === "test") {
        const input = z.object({
          provider: z.enum(["openai", "dsh"]).optional(),
          baseUrl: z.string().trim().max(500).optional(),
          apiKey: z.string().max(400).optional(),
          model: z.string().trim().max(160).optional(),
        }).parse(await body(16 * 1024));
        const saved = await readModelConfig();
        const provider = input.provider ?? saved.provider;
        const savedBase = saved.baseUrl.replace(/\/+$/, "");
        const cleanBase = (input.baseUrl || savedBase).replace(/\/+$/, "");
        if (provider === "openai") {
          if (!/^https?:\/\/[^\s]+$/i.test(cleanBase)) {
            return reply(response, 400, { ok: false, ms: 0, error: "接口地址必须是 http(s) 完整 URL" }), true;
          }
          if (cleanBase !== savedBase && !input.apiKey?.trim()) {
            return reply(response, 400, { ok: false, ms: 0, error: "更换接口地址时请填写新服务的 API Key" }), true;
          }
        }
        const apiKey = input.apiKey?.trim() || (cleanBase !== savedBase ? "" : saved.apiKey);
        const model = input.model || saved.model;
        const testConfig = { provider, baseUrl: cleanBase, apiKey, model, unrestricted: saved.unrestricted };
        const reportedModel = provider === "dsh" ? "dsh 当前模型" : model;
        const endpoint = modelEndpoint(testConfig);
        const startedAt = Date.now();
        try {
          // 走真实的 callJsonModel，无限制模式的注入也会一起被验证；直接测试当前传入的未保存草稿，不落库
          const sample = await callJsonModel('只输出一个 JSON 对象：{"ok":true}', "连通性测试，不要调用任何工具", {
            maxTokens: 256,
            timeoutMs: 90_000,
            enableThinking: false,
            configOverride: testConfig,
          });
          return reply(response, 200, { ok: true, ms: Date.now() - startedAt, model: reportedModel, endpoint, unrestricted: testConfig.unrestricted, sample }), true;
        } catch (error) {
          return reply(response, 200, { ok: false, ms: Date.now() - startedAt, model: reportedModel, endpoint, unrestricted: testConfig.unrestricted, error: error instanceof Error ? error.message : String(error) }), true;
        }
      }
    }
    if (resource === "cloud") {
      if (method === "GET" && id === "status") return reply(response, 200, cloudSync.status()), true;
      if (method === "PATCH" && id === "config" && !action) {
        const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(await body());
        return reply(response, 200, cloudSync.setEnabled(store, enabled)), true;
      }
      if (method === "PUT" && id === "token" && !action) {
        const { token } = z.object({ token: z.string().trim().min(1).max(128) }).strict().parse(await body());
        return reply(response, 200, await cloudSync.setCommunityToken(store, token)), true;
      }
      if (method === "DELETE" && id === "token" && !action) {
        return reply(response, 200, await cloudSync.setCommunityToken(store, null)), true;
      }
      if (method === "POST" && id === "sync") {
        const input = z.object({ full: z.boolean().optional() }).parse(await body());
        return reply(response, 200, await cloudSync.pull(store, { full: input.full })), true;
      }
      if (method === "POST" && id === "push-all") {
        return reply(response, 200, await cloudSync.pushAll(store)), true;
      }
    }
    // ---------- 方案编排器（打开网址 → 框选 → 试跑） ----------
    if (resource === "inspector") {
      if (method === "POST" && id === "open") {
        const input = z.object({ url: webUrl }).parse(await body());
        return reply(response, 200, await openInspector(input.url)), true;
      }
      if (id && method === "GET" && action === "frame") {
        const png = await inspectorFrame(id);
        response.writeHead(200, { "Content-Type": "image/png", "Content-Length": png.length, "Cache-Control": "no-store" });
        response.end(png);
        return true;
      }
      if (id && method === "GET" && action === "snapshot") return reply(response, 200, await inspectorSnapshot(id, url.searchParams.get("part") || undefined)), true;
      if (id && method === "GET" && !action) return reply(response, 200, inspectorInfo(id)), true;
      if (id && method === "POST" && action === "navigate") {
        const input = z.object({ url: webUrl }).parse(await body());
        return reply(response, 200, await inspectorNavigate(id, input.url)), true;
      }
      if (id && method === "POST" && action === "refresh") return reply(response, 200, await inspectorRefresh(id)), true;
      if (id && method === "GET" && action === "stream") {
        return await streamMjpeg(request, response, {
          isAlive: () => {
            try { inspectorInfo(id); return true; } catch { return false; }
          },
          isMuted: () => isStreamMuted(id),
          nextFrame: () => inspectorFrameJpeg(id, 55),
          targetActiveMs: 50,
          targetIdleMs: 150,
        });
      }
      if (id && method === "POST" && action === "eval") {
        const input = z.object({ expr: z.string().max(2000) }).parse(await body());
        return reply(response, 200, { value: await inspectorEval(id, input.expr) }), true;
      }
      if (id && method === "POST" && action === "pointer-click") {
        const input = z.object({ x: z.number(), y: z.number(), wander: z.boolean().optional() }).parse(await body());
        return reply(response, 200, await inspectorPointerClick(id, input.x, input.y, Boolean(input.wander))), true;
      }
      if (id && method === "POST" && action === "cdp") {
        const input = z.object({ method: z.string().max(80), params: z.record(z.string(), z.unknown()).optional() }).parse(await body());
        return reply(response, 200, { value: await inspectorCdp(id, input.method, input.params ?? {}) }), true;
      }
      if (id && method === "POST" && action === "visual") {
        const input = z.object({
          mode: z.enum(["step1", "step2_only", "step2_full", "step3_only", "act"]),
          anchorTemplateDataUrl: z.string().max(4_000_000).optional(),
          anchorTemplateScale: z.number().min(0.25).max(4).optional(),
          anchorMinScore: z.number().min(0.3).max(0.99).optional(),
          secondaryTemplateDataUrl: z.string().max(4_000_000).optional(),
          secondaryTemplateScale: z.number().min(0.25).max(4).optional(),
          targetMinScore: z.number().min(0.3).max(0.99).optional(),
          successTemplateDataUrl: z.string().max(4_000_000).optional(),
          successTemplateScale: z.number().min(0.25).max(4).optional(),
          successMinScore: z.number().min(0.3).max(0.99).optional(),
          roi: z.object({ fromLeft: z.number(), fromTop: z.number(), width: z.number(), height: z.number() }).optional(),
          targetOffsetX: z.number().optional(),
          targetOffsetY: z.number().optional(),
          anchorDisappear: z.boolean().optional(),
          targetDisappear: z.boolean().optional(),
          successAppear: z.boolean().optional(),
          verifyDelayMs: z.number().min(0).max(5000).optional(),
          verifyTimeoutMs: z.number().min(200).max(15000).optional(),
          verifyIntervalMs: z.number().min(50).max(1000).optional(),
          verifyMaxRetries: z.number().min(0).max(5).optional(),
        }).parse(await body());
        return reply(response, 200, await inspectorVisualAction(id, input)), true;
      }
      if (id && method === "POST" && action === "input") {
        const input = z.object({ events: z.array(z.record(z.string(), z.unknown())).max(200), pace: z.boolean().optional() }).parse(await body());
        return reply(response, 200, await inspectorInput(id, input.events, Boolean((input as { pace?: boolean }).pace))), true;
      }
      if (id && method === "POST" && action === "replay") {
        const input = z.object({
          anchorPng: z.string().min(40).max(4_000_000),
          secondaryPng: z.string().max(4_000_000).nullish(),
          successPng: z.string().max(4_000_000).nullish(),
          anchorDisappear: z.boolean().default(false),
          targetDisappear: z.boolean().default(false),
          roi: z.object({ fromLeft: z.number(), fromTop: z.number(), width: z.number(), height: z.number() }).nullish(),
          minScore: z.number().min(0.3).max(0.99).default(0.7),
          offsetX: z.number().min(-2000).max(2000).default(0),
          offsetY: z.number().min(-2000).max(2000).default(0),
          click: z.boolean().default(true),
        }).parse(await body());
        return reply(response, 200, await inspectorReplay(id, input)), true;
      }
      if (id && method === "DELETE") {
        await closeInspector(id);
        return reply(response, 200, { ok: true }), true;
      }
    }
    // ---------- 站点点击方案 ----------
    if (resource === "click-schemes") {
      if (method === "GET" && !id) {
        const host = url.searchParams.get("siteHost");
        const projectId = url.searchParams.get("projectId");
        return reply(response, 200, { schemes: store.listClickSchemes({ siteHost: host, projectId }) }), true;
      }
      if (method === "POST" && !id) {
        const input = z.object({
          id: z.number().int().positive().optional(),
          name: z.string().trim().min(1).max(80),
          siteHost: z.string().max(200).nullish(),
          projectId: z.string().max(80).nullish(),
          matchKind: z.string().max(40).nullish(),
          matchReason: z.string().max(200).nullish(),
          anchorPng: z.string().min(40).max(4_000_000),
          anchorScale: z.number().min(0.25).max(4).default(1),
          secondaryPng: z.string().max(4_000_000).nullish(),
          successPng: z.string().max(4_000_000).nullish(),
          anchorDisappear: z.boolean().default(false),
          targetDisappear: z.boolean().default(false),
          roi: z.object({ fromLeft: z.number(), fromTop: z.number(), width: z.number(), height: z.number() }).nullish(),
          minScore: z.number().min(0.3).max(0.99).default(0.72),
          offsetX: z.number().min(-2000).max(2000).default(0),
          offsetY: z.number().min(-2000).max(2000).default(0),
          action: z.enum(["click", "dblclick", "drag"]).default("click"),
          enabled: z.boolean().default(true),
        }).parse(await body());
        return reply(response, 200, store.saveClickScheme(input)), true;
      }
      if (method === "DELETE" && id) {
        store.deleteClickScheme(Number(id));
        return reply(response, 200, { ok: true }), true;
      }
      if (method === "POST" && id && action === "try") {
        const input = z.object({ url: webUrl }).parse(await body());
        const scheme = store.getClickScheme(Number(id));
        if (!scheme) return reply(response, 404, { error: "方案不存在" }), true;
        const host = new URL(input.url).hostname;
        const session = await browserManager.newSession([host], { kind: "inspector", label: host, purpose: "方案试跑" });
        try {
          await session.goto(input.url);
          await session.settle(800);
          const result = await runClickScheme(session, scheme);
          store.recordClickSchemeResult(scheme.id, result.hit && result.clicked);
          return reply(response, 200, result), true;
        } finally {
          await session.close().catch(() => undefined);
        }
      }
    }
    if (method === "GET" && resource === "stats" && !id) return reply(response, 200, store.getStats()), true;
    if (method === "GET" && resource === "stats" && id === "pending-summary") {
      const projectId = url.searchParams.get("projectId") || undefined;
      return reply(response, 200, store.getPendingTrackSummary(projectId)), true;
    }
    if (method === "GET" && resource === "stats" && id === "daily") {
      const days = Number(url.searchParams.get("days")) || 14;
      const projectId = url.searchParams.get("projectId") || undefined;
      const rawTz = url.searchParams.get("tzOffsetMinutes");
      const tzOffsetMinutes = rawTz != null && rawTz !== "" ? Number(rawTz) : undefined;
      return reply(response, 200, store.getDailyStats({ days, projectId, tzOffsetMinutes })), true;
    }
    if (method === "GET" && resource === "usage") {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      return reply(response, 200, { today: store.usage({ since: today.toISOString() }), total: store.usage() }), true;
    }
    if (method === "GET" && resource === "meta") return reply(response, 200, { linkTypes: store.linkTypes(), blockCodes: BLOCK_CODES }), true;
    if (method === "POST" && resource === "runner" && !id) {
      const { enabled } = z.object({ enabled: z.boolean() }).parse(await body());
      // Resuming from a "Google signed out" pause only makes sense once a session exists; otherwise the next job would pause it again.
      if (enabled && linkRunner.status().pausedKind === "google") {
        const result = await linkRunner.afterGoogleLogin(await browserManager.hasGoogleSession());
        return reply(response, 200, { ...result, ...linkRunner.status() }), true;
      }
      return reply(response, 200, linkRunner.setEnabled(enabled)), true;
    }
    if ((method === "PATCH" || method === "PUT" || method === "POST") && resource === "runner" && id === "config") {
      const input = z.object({
        httpConcurrency: z.number().int().min(1).max(100).optional(),
        egoFastConcurrency: z.number().int().min(1).max(10).optional(),
        egoInteractiveConcurrency: z.number().int().min(1).max(6).optional(),
      }).parse(await body());
      return reply(response, 200, linkRunner.setChannelConfig(input)), true;
    }
    if (method === "POST" && resource === "browser" && id === "login-done") {
      const status = await browserManager.finishManualLogin();
      return reply(response, 200, { ...status, ...(await linkRunner.afterGoogleLogin(status.loggedIn)) }), true;
    }
    if (method === "POST" && resource === "browser" && id === "login") {
      if (linkRunner.status().running.length) throw new Error("有任务正在运行，请先暂停执行并等待当前任务结束");
      await browserManager.openManualLogin();
      return reply(response, 200, browserManager.status()), true;
    }
    if (resource === "browser" && id === "spaces") {
      const enrich = <T extends { spaces: Array<{ spaceId: number; sessionId: string | null }> }>(view: T) => ({
        ...view,
        spaces: view.spaces.map((item) => {
          const job = linkRunner.findJobForSpace(item.sessionId, item.spaceId);
          return {
            ...item,
            jobId: job?.jobId ?? null,
            jobSourceHost: job?.sourceHost ?? null,
            jobKind: job?.jobKind ?? null,
          };
        }),
      });
      if (method === "GET" && !action) {
        if (!browserManager.supportsSpaceManagement) {
          return reply(response, 200, {
            supported: false,
            driver: browserManager.status().driver,
            summary: { total: 0, managedTotal: 0, active: 0, waitingHuman: 0, zombie: 0, pinned: 0, external: 0 },
            spaces: [],
            autoCleanup: { lastRunAt: null, lastCleanedCount: 0, totalCleanedCount: 0, lastError: null },
          }), true;
        }
        const view = await browserManager.listSpaces();
        return reply(response, 200, { supported: true, ...enrich(view) }), true;
      }
      if (method === "POST" && action === "cleanup" && !subId) {
        if (!browserManager.supportsSpaceManagement) throw new Error("当前浏览器驱动不支持 Ego 窗口清理");
        const input = z.object({ includePinned: z.boolean().optional() }).parse(await body());
        sweepInspectors();
        const res = await browserManager.cleanupZombieSpaces({
          includePinned: Boolean(input.includePinned),
          waitForCreating: true,
        });
        return reply(response, 200, { supported: true, ...enrich(res) }), true;
      }
      if (method === "POST" && action && subId === "close") {
        if (!browserManager.supportsSpaceManagement) throw new Error("当前浏览器驱动不支持关闭 Ego 窗口");
        const spaceId = Number(action);
        if (!Number.isInteger(spaceId) || spaceId < 0) return reply(response, 400, { error: "无效的窗口 ID" }), true;
        const input = z.object({ force: z.boolean().optional() }).parse(await body());
        const res = await browserManager.closeSpace(spaceId, { force: Boolean(input.force) });
        return reply(response, 200, { supported: true, ...enrich(res) }), true;
      }
    }

    if (resource === "sites") {
      if (method === "GET" && !id) {
        const filter = siteFilter(url);
        return reply(response, 200, url.searchParams.get("countOnly") === "1" ? store.countBatchSites(filter) : store.listSites(filter)), true;
      }
      if (method === "POST" && !id) {
        const input = z.object({
          url: webUrl,
          title: z.string().max(200).nullish(),
          waitPrescreen: z.boolean().optional(),
          skipPrescreen: z.boolean().optional(),
        }).parse(await body());
        const site = store.addSite(input.url, input.title);
        // 只要新站点录入进来，优先走「清洗源码 + Decision 1 + Hydrogen 复核」深度识别；预算达到上限时明确提醒，绝不静默跳过
        if (!input.skipPrescreen && site.status === "unexplored") {
          const aiEnabled = Boolean(process.env.GEMINI_API_KEY) && process.env.SITE_CLASSIFIER_DISABLED !== "true";
          if (aiEnabled) {
            if (isClassifierBudgetExhausted(store)) {
              const budget = getClassifierBudgetUsd(store);
              return reply(response, 201, {
                ...site,
                budgetExhausted: true,
                classifierWarning: `智能识别已达 $${budget.toFixed(2)} 预算上限，本次入站未执行自动识别，请放开额度后再继续`,
              }), true;
            }
            if (input.waitPrescreen) {
              const { site: classified } = await classifyAndSaveSite(store, site.sourceHost);
              return reply(response, 201, classified ?? site), true;
            }
            siteIntelligenceQueue.enqueue(store, [site.sourceHost]);
          } else {
            if (input.waitPrescreen) {
              const { site: screened } = await prescreenSite(store, site.sourceHost);
              return reply(response, 201, screened ?? site), true;
            }
            prescreenQueue.enqueue(store, [site.sourceHost]);
          }
        }
        return reply(response, 201, site), true;
      }
      if (method === "POST" && id === "sync") {
        const { added, hosts } = store.syncSitesFromBacklinksWithHosts();
        const aiEnabled = Boolean(process.env.GEMINI_API_KEY) && process.env.SITE_CLASSIFIER_DISABLED !== "true";
        if (aiEnabled && isClassifierBudgetExhausted(store)) {
          const budget = getClassifierBudgetUsd(store);
          return reply(response, 200, {
            added,
            prescreenQueued: 0,
            mode: "budget_exhausted",
            budgetExhausted: true,
            classifierWarning: `智能识别已达 $${budget.toFixed(2)} 预算上限，新同步站点未自动识别，请放开额度后再继续`,
          }), true;
        }
        const queued = hosts.length
          ? (aiEnabled ? siteIntelligenceQueue.enqueue(store, hosts) : prescreenQueue.enqueue(store, hosts))
          : 0;
        return reply(response, 200, { added, prescreenQueued: queued, mode: aiEnabled ? "ai_classifier" : "prescreen" }), true;
      }
      if (method === "POST" && id === "batch-status") {
        const input = z.object({
          hosts: z.array(z.string().trim().min(1)).min(1).max(200),
          status: z.enum(SITE_STATUSES),
          blockCode: z.enum(Object.keys(BLOCK_CODES) as [string, ...string[]]).nullish(),
          blockReason: z.string().max(400).nullish(),
        }).parse(await body());
        const blocked = input.status === "blocked" || input.status === "unsupported";
        let updated = 0;
        for (const host of input.hosts) {
          if (!store.getSite(host)) continue;
          store.updateSite(host, {
            status: input.status,
            blockCode: blocked ? ((input.blockCode as BlockCode | null) ?? "other") : null,
            blockReason: blocked ? (input.blockReason ?? null) : null,
          });
          updated++;
        }
        return reply(response, 200, { updated }), true;
      }
      if (id === "classify") {
        if (method === "GET" && !action) {
          return reply(response, 200, {
            ...siteIntelligenceQueue.status(),
            spentUsd: getClassifierSpendUsd(store),
            budgetUsd: getClassifierBudgetUsd(store),
            budgetExhausted: isClassifierBudgetExhausted(store),
          }), true;
        }
        if (method === "POST" && !action) {
          if (isClassifierBudgetExhausted(store)) {
            return reply(response, 402, {
              error: `智能识别已达 $${getClassifierBudgetUsd(store).toFixed(2)} 预算上限，请先放开额度后再继续`,
              budgetExhausted: true,
              spentUsd: getClassifierSpendUsd(store),
              budgetUsd: getClassifierBudgetUsd(store),
            }), true;
          }
          const input = z.object({ hosts: z.array(z.string()).max(20000).optional(), limit: z.number().int().min(1).max(20000).optional(), force: z.boolean().default(false) }).parse(await body());
          const targets = input.hosts?.length ? input.hosts : store.listSiteHosts({ statuses: input.force ? undefined : ["unexplored"] }, input.limit ?? 500);
          const queued = siteIntelligenceQueue.enqueue(store, targets, { force: input.force, persistResume: true });
          return reply(response, 200, { queued, status: siteIntelligenceQueue.status() }), true;
        }
        if (method === "POST" && action === "stop") {
          return reply(response, 200, siteIntelligenceQueue.stop()), true;
        }
        if (method === "POST" && action === "budget") {
          const input = z.object({ addUsd: z.number().positive().max(1000).optional(), budgetUsd: z.number().positive().max(10000).optional() }).parse(await body());
          const currentBudget = getClassifierBudgetUsd(store);
          const nextBudget = input.budgetUsd ?? (currentBudget + (input.addUsd ?? 10));
          setClassifierBudgetUsd(store, nextBudget);
          const status = siteIntelligenceQueue.resetBudgetPause(store);
          return reply(response, 200, { ...status, spentUsd: getClassifierSpendUsd(store), budgetUsd: getClassifierBudgetUsd(store), budgetExhausted: isClassifierBudgetExhausted(store) }), true;
        }
      }
      if (id === "prescreen") {
        if (method === "GET" && !action) return reply(response, 200, prescreenQueue.status()), true;
        if (method === "POST" && !action) {
          const input = z.object({
            hosts: z.array(z.string()).max(20000).optional(),
            limit: z.number().int().min(1).max(20000).optional(),
            onlyUntagged: z.boolean().optional(),
          }).parse(await body());
          const targets = input.hosts?.length
            ? input.hosts
            : store.listSiteHosts(
                { statuses: ["unexplored"], ...(input.onlyUntagged ? { tagged: "no" as const } : {}) },
                input.limit ?? 5000,
              );
          const queued = prescreenQueue.enqueue(store, targets);
          return reply(response, 200, { queued, totalCandidates: targets.length, status: prescreenQueue.status() }), true;
        }
      }
      if (id === "prescreen-backlog") {
        if (method === "GET" && !action) return reply(response, 200, prescreenQueue.status()), true;
        if (method === "POST" && !action) {
          const input = z.object({
            limit: z.number().int().min(1).max(20000).optional(),
            onlyUntagged: z.boolean().optional(),
          }).parse(await body());
          const res = prescreenQueue.enqueueBacklog(store, input);
          return reply(response, 200, { ...res, status: prescreenQueue.status() }), true;
        }
      }
      if (id === "restore-false-blocks" && method === "POST" && !action) {
        const input = z.object({ includeHistoricalSsl: z.boolean().optional() }).parse(await body());
        const res = store.restoreFalsePrescreenBlocks({ includeHistoricalSsl: Boolean(input.includeHistoricalSsl) });
        return reply(response, 200, res), true;
      }
      if (id === "recheck-historical-blocked") {
        if (method === "GET" && !action) return reply(response, 200, blockedRecheckQueue.status()), true;
        if (method === "POST" && !action) {
          const input = z.object({ limit: z.number().int().min(1).max(20000).optional() }).parse(await body());
          const res = blockedRecheckQueue.enqueueHistorical(store, input.limit ?? 5000);
          return reply(response, 200, { ...res, status: blockedRecheckQueue.status() }), true;
        }
      }
      if (id === "release-mislabeled-no-entry" && method === "POST" && !action) {
        return reply(response, 200, store.releaseMislabeledNoEntrySites()), true;
      }
      if (id === "metrics") {
        if (method === "GET" && !action) {
          return reply(response, 200, siteMetricsEnricher.status(store)), true;
        }
        const metricsConfigSchema = z.object({
          autoEnabled: z.boolean().optional(),
          dailyLimit: z.number().int().min(50).max(5000).optional(),
          batchSize: z.number().int().min(5).max(1000).optional(),
          intervalSec: z.number().int().min(30).max(3600).optional(),
          staleDays: z.number().int().min(1).max(365).optional(),
          database: z.string().regex(/^[a-z]{2}$/i).optional(),
          mode: z.enum(["rank_first", "full"]).optional(),
          trafficMinRank: z.number().int().min(0).max(100).optional(),
          minBatchToAutoRun: z.number().int().min(1).max(1000).optional(),
        });
        if (method === "POST" && (!action || action === "start")) {
          const input = metricsConfigSchema.extend({
            hosts: z.array(z.string()).max(5000).optional(),
            force: z.boolean().optional(),
          }).parse(await body());
          return reply(response, 200, siteMetricsEnricher.start(store, { ...input, source: "manual" })), true;
        }
        if (method === "POST" && action === "stop") {
          return reply(response, 200, siteMetricsEnricher.stop(store)), true;
        }
        if (method === "POST" && action === "config") {
          const input = metricsConfigSchema.parse(await body());
          siteMetricsEnricher.saveConfig(store, input);
          return reply(response, 200, siteMetricsEnricher.status(store)), true;
        }
        if (method === "POST" && action === "spam-check") {
          const input = z.object({
            hosts: z.array(z.string()).max(1000).optional(),
            statuses: z.array(z.enum(SITE_STATUSES)).optional(),
            limit: z.number().int().min(1).max(1000).optional(),
            force: z.boolean().optional(),
          }).parse(await body());
          const result = await siteMetricsEnricher.runSpamScoreCheck(store, input);
          return reply(response, 200, result), true;
        }
      }
      if (id === "miner") {
        if (method === "GET" && !action) {
          return reply(response, 200, siteMiner.status(store)), true;
        }
        const minerConfigSchema = z.object({
          autoEnabled: z.boolean().optional(),
          dailySeedLimit: z.number().int().min(1).max(200).optional(),
          intervalSec: z.number().int().min(15).max(1800).optional(),
          minSeedCount: z.number().int().min(2).max(10).optional(),
          minAuthorityScore: z.number().int().min(0).max(100).optional(),
          pageSize: z.number().int().min(10).max(500).optional(),
          devtoArticlesPerRun: z.number().int().min(5).max(100).optional(),
          staleDays: z.number().int().min(1).max(365).optional(),
          seedMinAs: z.number().int().min(0).max(100).optional(),
          seedMaxAs: z.number().int().min(10).max(100).optional(),
          scheduleIntervalDays: z.number().int().min(1).max(30).optional(),
          maxHighRankUnexplored: z.number().int().min(0).max(100000).optional(),
          minScreenBatch: z.number().int().min(1).max(500).optional(),
          lookbackDays: z.number().int().min(7).max(365).optional(),
          enableProjectCompetitors: z.boolean().optional(),
          enablePublicSeeds: z.boolean().optional(),
          enableCloudCoordination: z.boolean().optional(),
          projectCompetitorRefreshDays: z.number().int().min(1).max(180).optional(),
          projectCompetitorsPerProject: z.number().int().min(3).max(50).optional(),
        });
        if (method === "POST" && (!action || action === "start")) {
          const input = minerConfigSchema.extend({ resetDaily: z.boolean().optional() }).parse(await body());
          return reply(response, 200, siteMiner.start(store, { ...input, source: "manual" })), true;
        }
        if (method === "POST" && action === "stop") {
          return reply(response, 200, siteMiner.stop(store)), true;
        }
        if (method === "POST" && action === "config") {
          const input = minerConfigSchema.parse(await body());
          siteMiner.saveConfig(store, input);
          return reply(response, 200, siteMiner.status(store)), true;
        }
        if (method === "POST" && action === "clean-seeds") {
          const res = siteMiner.cleanPendingSeeds(store);
          return reply(response, 200, { ...res, status: siteMiner.status(store) }), true;
        }
        if (method === "POST" && action === "collect") {
          const res = await siteMiner.collectSeeds(store, { source: "manual" });
          return reply(response, 200, { ...res, status: siteMiner.status(store) }), true;
        }
        if (method === "POST" && action === "collect-project-seeds") {
          const input = z.object({ force: z.boolean().optional() }).parse(await body());
          const res = await siteMiner.collectProjectCompetitorSeeds(store, { source: "manual", force: Boolean(input.force) });
          return reply(response, 200, { ...res, status: siteMiner.status(store) }), true;
        }
        if (method === "POST" && action === "seeds") {
          const input = z.object({ text: z.string().min(1).max(20000) }).parse(await body());
          const added = siteMiner.addManualSeeds(store, input.text);
          return reply(response, 200, { ...added, status: siteMiner.status(store) }), true;
        }
      }
      if (id && method === "GET" && !action) {
        const site = store.getSite(id);
        if (!site) return reply(response, 404, { error: "站点不存在" }), true;
        return reply(response, 200, { site, recipe: store.getRecipeAny(id), playbook: store.getPlaybook(id), versions: store.listPlaybookVersions(id), account: (({ passwordCipher, ...rest }) => ({ ...rest, hasPassword: Boolean(passwordCipher) }))(store.getAccount(site.entryUrl) ?? { passwordCipher: null }) }), true;
      }
      if (id && method === "GET" && action === "account-password") {
        const site = store.getSite(id);
        if (!site) return reply(response, 404, { error: "站点不存在" }), true;
        const account = store.getAccount(site.entryUrl);
        if (!account?.passwordCipher) return reply(response, 200, { hasPassword: false, password: null }), true;
        return reply(response, 200, { hasPassword: true, password: accountVault.decrypt(account.passwordCipher) }), true;
      }
      if (id && method === "PATCH" && !action) return reply(response, 200, store.updateSite(id, siteSchema.parse(await body()) as Parameters<typeof store.updateSite>[1])), true;
      if (id && method === "PUT" && action === "playbook") {
        const input = playbookSchema.parse(await body());
        const playbook = store.savePlaybook(id, { aiNotes: input.aiNotes, humanGuidance: input.humanGuidance, author: "human", changeNote: input.changeNote ?? "人工修改" });
        const retried = input.retry ? store.retrySiteJobs(id, jobId => linkRunner.resumeHuman(jobId, "resolved")) : 0;
        if (retried > 0 && !linkRunner.status().enabled && !linkRunner.status().pausedKind) {
          const ids = store.listJobs({ sourceHost: id, statuses: ["queued"], pageSize: 50 }).records.map((j) => j.id);
          linkRunner.allowWhilePaused(ids);
        }
        return reply(response, 200, { playbook, retried }), true;
      }
      if (id && method === "POST" && action === "classify") {
        const { site, classification, skippedReason } = await classifyAndSaveSite(store, id);
        return reply(response, 200, { site, classification, skippedReason, spentUsd: getClassifierSpendUsd(store), budgetUsd: getClassifierBudgetUsd(store) }), true;
      }
      if (id && method === "POST" && action === "retry") {
        const retried = store.retrySiteJobs(id, jobId => linkRunner.resumeHuman(jobId, "resolved"));
        if (retried > 0 && !linkRunner.status().enabled && !linkRunner.status().pausedKind) {
          const ids = store.listJobs({ sourceHost: id, statuses: ["queued"], pageSize: 50 }).records.map((j) => j.id);
          linkRunner.allowWhilePaused(ids);
        }
        return reply(response, 200, { retried }), true;
      }
      if (id && method === "POST" && action === "recipe") {
        const input = z.object({ status: z.enum(["active", "disabled"]) }).parse(await body());
        return reply(response, 200, store.setRecipeStatus(id, input.status)), true;
      }
    }

    if (resource === "projects") {
      if (method === "GET" && !id) {
        return reply(
          response,
          200,
          store.listProjects().map((project) => ({
            ...project,
            counts: store.projectStats(project.id),
            dailyQuota: store.getProjectDailyQuota(project.id),
            attentionCount: store.attentionCount(project.id),
          })),
        ), true;
      }
      if (method === "POST" && id === "generate-profile") {
        const input = z.object({ url: webUrl, name: z.string().max(120).default("") }).parse(await body());
        return reply(response, 200, await generateProjectProfile(input.url, input.name)), true;
      }
      if (method === "POST" && id === "upload-media") {
        const input = z.object({
          dataUrl: z.string().min(30),
          kind: z.enum(["logo", "screenshot"]),
          label: z.string().max(120).optional(),
        }).parse(await body(14 * 1024 * 1024));
        return reply(response, 200, await saveUploadedMedia(input)), true;
      }
      if (method === "POST" && id === "capture-media") {
        const input = z.object({
          url: webUrl,
          projectId: z.string().trim().optional(),
          captureLogo: z.boolean().default(true),
          captureScreenshot: z.boolean().default(true),
          preferOgImage: z.boolean().default(true),
          persist: z.boolean().default(false),
        }).parse(await body());
        const captured = await captureProjectMedia(input.url, {
          captureLogo: input.captureLogo,
          captureScreenshot: input.captureScreenshot,
          preferOgImage: input.preferOgImage,
        });
        if (input.persist && input.projectId) {
          const project = store.getProject(input.projectId);
          if (project) {
            const current = readProjectMedia(project);
            const nextLogo = input.captureLogo && captured.logo ? captured.logo : current.logo ?? null;
            const prevShots = current.screenshots ?? [];
            const capturedShots = captured.screenshots.length ? captured.screenshots : (captured.screenshot ? [captured.screenshot] : []);
            const nextShots = input.captureScreenshot && capturedShots.length > 0
              ? [...capturedShots, ...prevShots.filter((s) => s.source !== "auto_capture")]
              : prevShots;
            const nextImageUrl = project.imageUrl || captured.ogImageUrl || nextLogo?.sourceUrl || null;
            store.saveProject(project.id, {
              imageUrl: nextImageUrl,
              assets: { ...(project.assets ?? {}), media: { logo: nextLogo, screenshots: nextShots.slice(0, 6) } },
            });
          }
        }
        return reply(response, 200, captured), true;
      }
      if (method === "POST" && !id) {
        const saved = store.saveProject(null, projectSchema.parse(await body()) as never);
        try { siteMiner.syncManualProjectCompetitors(store); } catch { /* ignore */ }
        return reply(response, 201, saved), true;
      }
      if (method === "PATCH" && id) {
        const { expectedLandingPageUrl, assetsPatch, ...patch } = projectPatchSchema.parse(await body());
        const current = store.getProject(id);
        if (expectedLandingPageUrl !== undefined && current?.landingPageUrl !== expectedLandingPageUrl) {
          return reply(response, 409, { error: "项目或推广页已变更，请刷新后重新确认。" }), true;
        }
        // 只改策略时不能写回旧的名称、推广网址和素材。
        if (assetsPatch) {
          patch.assets = { ...current?.assets, ...assetsPatch };
          for (const [key, value] of Object.entries(assetsPatch)) {
            if (value === null) delete patch.assets[key];
          }
        }
        const saved = store.saveProject(id, patch);
        try { siteMiner.syncManualProjectCompetitors(store); } catch { /* ignore */ }
        return reply(response, 200, saved), true;
      }
      if (method === "DELETE" && id && !action) { store.deleteProject(id); return reply(response, 200, { deleted: true }), true; }
      if (method === "GET" && id && action === "sites") return reply(response, 200, store.postedSites(id)), true;
      if (method === "GET" && id && action === "overview") return reply(response, 200, store.projectOverview(id)), true;
      if (method === "GET" && id && action === "backlink-profile") {
        const includeLinks = url.searchParams.get("includeLinks") === "1" || url.searchParams.get("includeLinks") === "true";
        const linksLimit = Number(url.searchParams.get("linksLimit")) || 50;
        return reply(response, 200, store.projectBacklinkProfile(id, { includeLinks, linksLimit })), true;
      }
      if (id && action === "boost-links") {
        if (method === "GET" && !subId) {
          const rawStatus = url.searchParams.get("status") || "all";
          const status = rawStatus === "all" || BOOST_LINK_STATUSES.includes(rawStatus as BoostLinkStatus) ? (rawStatus as BoostLinkStatus | "all") : "all";
          return reply(response, 200, store.listBoostLinks(id, status)), true;
        }
        if (method === "POST" && !subId) {
          const input = z.object({
            url: z.string().optional(),
            urls: z.array(z.string()).max(100).optional(),
            title: z.string().max(120).nullish(),
            note: z.string().max(240).nullish(),
            targetMentions: z.number().int().min(1).max(20).optional(),
          }).parse(await body());
          const rawLines = [
            ...(input.url ? input.url.split(/\r?\n/) : []),
            ...(input.urls ?? []).flatMap((item) => item.split(/\r?\n/)),
          ]
            .map((line) => line.trim())
            .filter(Boolean);
          if (!rawLines.length) throw new Error("请至少输入一条待引流网址");
          let added = 0;
          let skipped = 0;
          const invalid: string[] = [];
          for (const rawUrl of rawLines) {
            try {
              const res = store.addBoostLink(id, {
                url: rawUrl,
                title: input.title,
                note: input.note,
                targetMentions: input.targetMentions,
                source: "manual",
              });
              if (res.created) added++;
              else skipped++;
            } catch (error) {
              invalid.push(`${rawUrl}：${error instanceof Error ? error.message : "无效网址"}`);
            }
          }
          if (added === 0 && skipped === 0 && invalid.length > 0) {
            throw new Error(invalid[0]);
          }
          return reply(response, 200, { added, skipped, invalid, ...store.listBoostLinks(id) }), true;
        }
        if (method === "PATCH" && subId) {
          const input = z.object({
            title: z.string().max(120).nullish(),
            note: z.string().max(240).nullish(),
            targetMentions: z.number().int().min(1).max(20).optional(),
            status: z.enum(BOOST_LINK_STATUSES).optional(),
          }).parse(await body());
          return reply(response, 200, store.updateBoostLink(id, subId, input)), true;
        }
        if (method === "DELETE" && subId) {
          store.deleteBoostLink(id, subId);
          return reply(response, 200, { deleted: true }), true;
        }
      }
    }

    if (resource === "batches") {
      if (method === "GET" && !id) {
        const projectId = url.searchParams.get("projectId") || undefined;
        return reply(response, 200, store.listBatches(50, projectId)), true;
      }
      if (method === "POST" && !id) {
        const input = batchSchema.parse(await body());
        if (input.kind === "publish" && input.expectedLandingPageUrl !== undefined &&
            (input.projectIds.length !== 1 || store.getProject(input.projectIds[0])?.landingPageUrl !== input.expectedLandingPageUrl)) {
          return reply(response, 409, { error: "项目或推广页已变更，请刷新并重新确认发布目标。" }), true;
        }
        // 使用 filter 建发布任务时，一次性读取目标项目的 publishMix 配比配置（博客评论最低优先级），
        // 再按「项目配比 + 分层随机 + 72h 跨项目同站冷却」抽样选取；用户显式指定 linkTypes 时不覆盖。
        const publishMix =
          input.kind === "publish" && !input.hosts?.length && !(input.filter?.linkTypes && input.filter.linkTypes.length > 0)
            ? store.getProjectPublishMix(input.projectIds[0] ?? null)
            : null;
        const hosts = input.hosts?.length ? input.hosts : store.pickSiteHostsForBatch(input.filter ?? {}, input.limit, { publishMix });
        const name = input.name || `${input.kind === "explore" ? "探索" : "发布"} ${hosts.length} 个站点${input.skipHuman ? "（无人值守）" : ""} · ${new Date().toLocaleString("zh-CN", { hour12: false })}`;
        const rawTargetUrl = input.campaignGoal?.targetUrl ?? input.targetUrl;
        const rawAnchors = input.campaignGoal?.anchorTexts ?? input.anchorTexts;
        const rawNote = input.campaignGoal?.note ?? input.goalNote;
        const campaignGoal: CampaignGoal | null =
          rawTargetUrl || rawAnchors?.length || rawNote
            ? { targetUrl: rawTargetUrl || null, anchorTexts: rawAnchors ?? null, note: rawNote || null }
            : null;
        const shouldBypass = input.runWhilePaused ?? Boolean(input.hosts?.length && input.hosts.length <= 5);
        const runnerStatus = linkRunner.status();
        const willBypass = Boolean(shouldBypass && !runnerStatus.enabled && !runnerStatus.pausedKind);
        const autoReplenish = input.kind === "publish" && !input.hosts?.length && Boolean(input.filter) && (input.autoReplenish ?? true);
        const targetCount = input.limit ?? hosts.length;
        const result = store.createBatch({
          name,
          kind: input.kind,
          hosts,
          projectIds: input.projectIds,
          includeBlocked: input.includeBlocked,
          skipHuman: input.skipHuman,
          campaignGoal,
          ...(autoReplenish && targetCount > 0
            ? {
                replenishPlan: {
                  targetPerProject: targetCount,
                  filter: input.filter!,
                  publishMix,
                  quotas: publishMix ? allocateMixQuotas(targetCount, publishMix) : null,
                  includeBlocked: input.includeBlocked,
                  skipHuman: input.skipHuman,
                  campaignGoal,
                  runWhilePaused: willBypass,
                },
              }
            : {}),
        });
        let runningWhilePaused = false;
        if (willBypass) {
          const ids = store.listJobs({ batchId: result.batch.id, statuses: ["queued"], pageSize: 200 }).records.map((j) => j.id);
          runningWhilePaused = linkRunner.allowWhilePaused(ids);
        }
        return reply(response, 201, { ...result, runningWhilePaused }), true;
      }
      if (method === "POST" && id === "stop-all" && !action) {
        const input = z.object({
          projectId: z.string().trim().optional(),
          kinds: z.array(z.enum(["publish", "explore", "article"])).optional(),
        }).parse(await body());
        const res = store.stopAllActiveBatches({
          projectId: input.projectId || undefined,
          kinds: input.kinds?.length ? input.kinds : undefined,
        });
        for (const jobId of res.cancelJobIds) linkRunner.cancel(jobId);
        return reply(response, 200, {
          stoppedBatches: res.stoppedBatches,
          cancelledQueued: res.cancelledQueued,
          cancelledRunning: res.cancelJobIds.length,
        }), true;
      }
      if (method === "POST" && id && action === "resume-target") {
        const input = z.object({
          targetPerProject: z.number().int().min(1).max(200).optional(),
          maxAttemptsPerProject: z.number().int().min(10).max(2000).optional(),
        }).parse(await body());
        const res = store.resumeBatchToTarget(id, input.targetPerProject ?? 15, input.maxAttemptsPerProject ?? 200);
        if (linkRunner.status().enabled) {
          linkRunner.setEnabled(true);
        } else if (res.addedIds.length > 0) {
          linkRunner.allowWhilePaused(res.addedIds);
        }
        return reply(response, 200, res), true;
      }
      if (method === "POST" && id && action) {
        const next = { pause: "paused", resume: "running", stop: "stopped" }[action] as "paused" | "running" | "stopped" | undefined;
        if (!next) return reply(response, 404, { error: "未知操作" }), true;
        const batch = store.setBatchStatus(id, next);
        if (next === "running") {
          store.replenishBatch(id);
          if (linkRunner.status().enabled) linkRunner.setEnabled(true);
        }
        if (next === "stopped") for (const job of store.listJobs({ batchId: id, statuses: ["running", "needs_human"], pageSize: 200 }).records) linkRunner.cancel(job.id);
        return reply(response, 200, store.getBatch(id)!), true;
      }
    }

    if (resource === "jobs") {
      const rawBucket = url.searchParams.get("attentionBucket") ?? undefined;
      const attentionBucket = rawBucket && (ATTENTION_BUCKETS as readonly string[]).includes(rawBucket) ? (rawBucket as AttentionBucket) : undefined;
      const rawTrackMode = url.searchParams.get("trackMode") ?? undefined;
      const trackMode = rawTrackMode && (JOB_TRACK_MODES as readonly string[]).includes(rawTrackMode) ? (rawTrackMode as JobTrackMode) : undefined;
      const rawSort = url.searchParams.get("sort") ?? undefined;
      const sort = rawSort === "recent" || rawSort === "live_recent" || rawSort === "next_check" ? rawSort : "default";
      const rawTz = url.searchParams.get("tzOffsetMinutes");
      const tzOffsetMinutes = rawTz != null && Number.isFinite(Number(rawTz)) ? Number(rawTz) : undefined;
      const jobQuery = {
        search: url.searchParams.get("search") ?? undefined,
        statuses: list(url, "status"),
        kinds: list(url, "kind"),
        projectIds: list(url, "projectId"),
        batchId: url.searchParams.get("batchId") ?? undefined,
        sourceHost: url.searchParams.get("sourceHost") ?? undefined,
        attention: url.searchParams.get("attention") === "1" || attentionBucket === "verification" || attentionBucket === "active_human",
        attentionBucket,
        posted: url.searchParams.get("posted") === "1",
        includeNoHyperlink: url.searchParams.get("includeNoHyperlink") === "1",
        excludeCancelled: url.searchParams.get("excludeCancelled") === "1",
        excludeBlacklist: url.searchParams.get("excludeBlacklist") === "1",
        dateFrom: url.searchParams.get("dateFrom") ?? undefined,
        dateTo: url.searchParams.get("dateTo") ?? undefined,
        tzOffsetMinutes,
        linkRels: list(url, "linkRel"),
        linkTypes: list(url, "linkType"),
        trackMode,
      };
      if (method === "GET" && !id) {
        const result = store.listJobs({
          page: Number(url.searchParams.get("page")) || 1,
          pageSize: Number(url.searchParams.get("pageSize")) || 25,
          sort,
          ...jobQuery,
        });
        // 为当前页列表补充是否存在成果截图的标记，便于成果页展示图标提示
        return reply(response, 200, {
          ...result,
          ...(jobQuery.attention ? { attentionSummary: store.attentionSummary(jobQuery.projectIds) } : {}),
          records: result.records.map((item) => ({ ...item, resultScreenshot: existsSync(evidencePath(item.id, "result")) })),
        }), true;
      }
      if (id === "export" && method === "GET" && !action) {
        const { pages, total } = store.prepareJobExport(jobQuery, Number(url.searchParams.get("limit")));
        const compact = url.searchParams.get("compact") === "1";
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        try {
          await pipeline(async function* () {
            let emitted = 0;
            yield '{"records":[';
            for (const page of pages) {
              if (!page.length) continue;
              const rows = page.map(job => {
                if (!compact || !job.content) return JSON.stringify(job);
                const { campaignGoal, targetUrl, publishMode } = job.content;
                return JSON.stringify({ ...job, content: { campaignGoal, targetUrl, publishMode } });
              });
              yield (emitted ? "," : "") + rows.join(",");
              emitted += rows.length;
            }
            yield `],"total":${total},"truncated":${emitted < total}}`;
          }, response);
        } catch {
          // 已开始输出时无法再写错误 JSON。中断传输，前端不得把半份数据当作完整导出。
          response.destroy();
        }
        return true;
      }
      if (id === "resolve-human-batch" && method === "POST" && !action) {
        const input = z.object({ action: z.enum(["continue", "abandon"]), projectId: z.string().trim().optional() }).parse(await body());
        return reply(response, 200, { count: store.resolveAllLostHumanJobs(input.action, input.projectId || undefined) }), true;
      }
      if (id === "clear-blocked-uncertain" && method === "POST" && !action) {
        const input = z.object({ projectId: z.string().trim().optional() }).parse(await body());
        return reply(response, 200, { count: store.markBlockedUncertainNotPosted(input.projectId || undefined) }), true;
      }
      if (id === "reset-attention" && method === "POST" && !action) {
        const input = z.object({ projectId: z.string().trim().optional() }).parse(await body());
        for (const waitingId of linkRunner.status().waiting) {
          if (!input.projectId || store.getJob(waitingId)?.projectId === input.projectId) {
            linkRunner.cancel(waitingId);
          }
        }
        return reply(response, 200, store.resetAttentionForIteration(input.projectId || undefined)), true;
      }
      if (id === "retry-failed" && method === "POST" && !action) {
        const input = z.object({ projectId: z.string().trim().optional() }).parse(await body());
        return reply(response, 200, store.retryFailedJobs(input.projectId || undefined)), true;
      }
      if (id === "audit-uncertain" && method === "POST" && !action) {
        const input = z.object({ limit: z.number().int().min(1).max(80).optional(), projectId: z.string().trim().optional() }).parse(await body());
        return reply(response, 200, await auditUncertainJobs(store, { limit: input.limit, projectId: input.projectId || undefined })), true;
      }
      if (id === "verify-submitted") {
        if (method === "GET" && !action) return reply(response, 200, submittedVerifySweep.status()), true;
        if (method === "POST" && !action) {
          const input = z.object({
            directoryOnly: z.boolean().optional(),
            limit: z.number().int().min(1).max(1000).optional(),
            concurrency: z.number().int().min(1).max(16).optional(),
            projectIds: z.array(z.string().trim().min(1)).optional(),
            search: z.string().trim().optional(),
            linkRels: z.array(z.string().min(1)).optional(),
            linkTypes: z.array(z.string().min(1)).optional(),
            trackMode: z.enum(["rechecking", "stale", "submitted"]).optional(),
            projectId: z.string().trim().optional(),
          }).parse(await body());
          return reply(response, 200, submittedVerifySweep.start(store, input)), true;
        }
      }
      if (id && method === "GET" && !action) {
        const job = store.getJob(id);
        if (!job) return reply(response, 404, { error: "任务不存在" }), true;
        const screenshots = {
          result: existsSync(evidencePath(id, "result")),
          before: existsSync(evidencePath(id, "before")),
          final: existsSync(evidencePath(id, "final")),
        };
        const site = store.getSite(job.sourceHost);
        const playbook = store.getPlaybook(job.sourceHost);
        const recipe = store.getRecipeAny(job.sourceHost);
        return reply(response, 200, {
          job: { ...job, resultScreenshot: screenshots.result },
          site,
          playbook,
          recipe,
          screenshots,
          usage: store.usage({ jobId: id }),
          events: store.listEvents(id, Number(url.searchParams.get("after")) || 0),
        }), true;
      }
      if (id && method === "GET" && action === "screenshot") {
        const rawKind = url.searchParams.get("kind");
        const allowedKinds: ScreenshotKind[] = ["result", "before", "final", "captcha", "diag-1", "diag-2", "diag-3"];
        const kind: ScreenshotKind = allowedKinds.includes(rawKind as ScreenshotKind) ? (rawKind as ScreenshotKind) : "final";
        const file = evidencePath(id, kind);
        if (!existsSync(file)) return reply(response, 404, { error: "没有截图" }), true;
        response.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
        response.end(readFileSync(file));
        return true;
      }
      if (id && method === "GET" && action === "diagnostic") {
        const slot = Number(url.searchParams.get("slot") || 1);
        const bundle = readDiagnosticBundle(EVIDENCE_DIR, id, slot);
        if (!bundle) return reply(response, 404, { error: "未找到该异常现场记录" }), true;
        return reply(response, 200, bundle), true;
      }
      if (id && method === "GET" && action === "live") return reply(response, 200, await linkRunner.liveInfo(id)), true;
      if (id && method === "GET" && action === "stream") {
        return await streamMjpeg(request, response, {
          isAlive: () => linkRunner.isJobLive(id),
          isMuted: () => false,
          nextFrame: () => linkRunner.jobFrameJpeg(id, 55),
          waitDelay: (ms) => linkRunner.waitForJobFrame(id, ms),
          lastActivityAt: () => linkRunner.lastJobInputAt(id),
          targetActiveMs: 35,
          targetIdleMs: 150,
        });
      }
      if (id && method === "POST" && action === "input") {
        const input = z.object({ events: z.array(z.record(z.string(), z.unknown())).max(200), pace: z.boolean().optional(), since: z.string().optional() }).parse(await body());
        return reply(response, 200, await linkRunner.jobInput(id, input.events, Boolean(input.pace), input.since)), true;
      }
      if (id && method === "POST" && (action === "handoff" || action === "takeover")) {
        const { since } = z.object({ since: z.string().optional() }).parse(await body());
        return reply(response, 200, action === "handoff" ? await linkRunner.handOffJob(id, since) : await linkRunner.takeOverJob(id, since)), true;
      }
      if (id && method === "POST" && action === "retry") {
        const input = z.object({ skipHuman: z.boolean().optional(), prioritize: z.boolean().optional() }).parse(await body());
        const job = store.retryJob(id, { skipHuman: input.skipHuman, prioritize: input.prioritize });
        linkRunner.resumeHuman(id, "resolved");
        linkRunner.allowWhilePaused(id);
        return reply(response, 200, job), true;
      }
      if (id && method === "POST" && action === "requeue-with-guidance") {
        const input = z.object({
          confirmNotPosted: z.boolean().optional(),
          guidance: z.string().max(4000).optional(),
          saveToSitePlaybook: z.boolean().optional(),
          entryUrl: webUrl.nullish(),
        }).parse(await body());
        const res = store.requeueWithGuidance(id, { ...input, entryUrl: input.entryUrl ?? undefined });
        linkRunner.resumeHuman(id, "resolved");
        linkRunner.allowWhilePaused(id);
        return reply(response, 200, res), true;
      }
      if (id && method === "POST" && action === "save-guidance") {
        const input = z.object({
          guidance: z.string().trim().max(4000).optional(),
          entryUrl: webUrl.nullish(),
          markReviewed: z.boolean().optional(),
        }).parse(await body());
        return reply(response, 200, store.saveJobGuidanceOnly(id, { ...input, entryUrl: input.entryUrl ?? undefined })), true;
      }
      if (id && method === "POST" && action === "mark-unpublishable") {
        const input = z.object({
          reason: z.string().trim().max(1000).optional(),
          blockCode: z.enum(Object.keys(BLOCK_CODES) as [string, ...string[]]).optional(),
        }).parse(await body());
        const result = store.confirmJobSiteUnpublishable(id, { reason: input.reason, blockCode: input.blockCode as BlockCode | undefined });
        linkRunner.resumeHuman(id, "resolved");
        return reply(response, 200, result), true;
      }
      if (id && method === "POST" && action === "human") {
        const input = z.object({
          action: z.enum(["continue", "abandon", "verify-only"]), since: z.string().optional(), requeue: z.boolean().optional(),
        }).refine(v => !v.requeue || v.action === "continue", "仅无现场的继续操作可明确选择重新排队").parse(await body());
        return reply(response, 200, await linkRunner.answerHuman(store, id, input)), true;
      }
      if (id && method === "POST" && action === "not-posted") {
        const job = store.markNotPosted(id);
        linkRunner.resumeHuman(id, "resolved");
        return reply(response, 200, job), true;
      }
      if (id && method === "POST" && action === "dismiss") {
        const job = store.dismissJob(id);
        linkRunner.resumeHuman(id, "resolved");
        return reply(response, 200, job), true;
      }
      if (id && method === "POST" && action === "live") {
        const input = z.object({ resultUrl: webUrl.nullish() }).parse(await body());
        const job = store.markLive(id, input.resultUrl);
        linkRunner.resumeHuman(id, "resolved");
        return reply(response, 200, job), true;
      }
      if (id && method === "POST" && action === "cancel") {
        const job = store.getJob(id);
        if (!job) throw new Error("任务不存在");
        if (!linkRunner.cancel(id) && job.status === "queued") store.updateJob(id, { status: "cancelled", stage: "已取消", reason: "用户取消" });
        return reply(response, 200, store.getJob(id)), true;
      }
      if (id && method === "POST" && action === "verify") {
        const job = store.getJob(id);
        if (!job || (job.kind !== "publish" && job.kind !== "article")) throw new Error("只有发布或发文任务可以核验");
        await verifyJob(store, job, undefined, undefined, null, { httpOnly: url.searchParams.get("httpOnly") === "1" });
        return reply(response, 200, store.getJob(id)), true;
      }
    }
    reply(response, 404, { error: "接口不存在" });
  } catch (error) {
    const message = error instanceof z.ZodError ? error.issues.map((issue) => `${issue.path.length ? `${issue.path.join(".")} ` : ""}${issue.message}`).join("；") : error instanceof Error ? error.message : String(error);
    reply(response, error instanceof HumanSessionConflict ? 409 : 400, { error: message });
  }
  return true;
}
